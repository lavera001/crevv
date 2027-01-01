/**
 * PublishConfirmModal.tsx — Shared confirmation modal for live publishing.
 *
 * Reused by Studio, Campaigns, Home, Calendar, and CalendarDialog.
 * - Supports Bluesky and X (sequential per-platform preflight and publishing).
 * - Generates a fresh idempotency_key per platform when opened (reused on
 *   manual retries within the same modal session).
 * - Never skips confirmation (even if Auto-approve is toggled elsewhere).
 * - Never auto-retries uncertain outcomes; X unknown_outcome offers explicit
 *   two-choice recovery ("Check X & Mark as Published" vs "Retry Publishing").
 */

import { stripCharCountAnnotations } from "../../lib/generationContext";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  APPLE_PODCASTS_CONNECT_URL,
  BridgeCallError,
  SPOTIFY_CREATORS_DASH_URL,
  SPOTIFY_CREATORS_SUBMIT_URL,
  SUBSTACK_NOTES_URL,
  SUBSTACK_PUBLISH_URL,
  draftRead,
  openExternalUrl,
  publishPost,
  publishPreflight,
  publishResolveUnknown,
  socialProbePermissions,
  type PublishAlreadyPublished,
  type PublishPostResult,
  type PublishPreflightResult,
  type TikTokCreatorInfoWire,
} from "../../bridge";
import { PLATFORM_NAME, PlatformMark, UiIcon } from "../icons";
import { navigateTo } from "../navigate";
import { formatBytes, resolveArtifactUrl, type DraftArtifactWire } from "../../lib/draftMedia";
import { isPlatformLiveConnectable, useSocialStatusOptional } from "../state/socialStatus";
import { useWorkbenchDispatchOptional } from "../state/WorkbenchProvider";
import { DarkSelect } from "./DarkSelect";
import { Modal } from "./Modal";

export interface PublishSlotItem {
  slotId: string;
  title: string;
  date?: string;
  time?: string;
  platforms: string[];
  draftId?: string;
  draftText?: string;
  draftUpdatedAt?: string;
  mediaArtifacts?: DraftArtifactWire[];
}

export interface PublishErrorInfo {
  kind?: string;
  message: string;
  recordId?: string;
  idempotencyKey: string;
  code?: number;
  isConflict?: boolean;
  platform?: string;
}

export interface PublishConfirmModalProps {
  id?: string;
  title?: string;
  /** Single-post mode: destination platforms selected by user. */
  platforms?: string[];
  /** Single-post mode: bound core draft id (optional; if missing, blocks publish). */
  draftId?: string;
  /** Single-post mode: draft title for preview header. */
  postTitle?: string;
  /** Single-post mode: body text shown in preview. */
  previewText?: string;
  /** Single-post mode: optional per-platform adapted preview text (e.g. `{ bluesky, x }`). */
  previewTextByPlatform?: Record<string, string>;
  /** Single-post mode: true when publishing a Bluesky adapted override copy. */
  usingPlatformOverride?: boolean;
  /** Single-post mode: platforms whose preview text is an adapted override copy. */
  overridePlatforms?: string[];
  /** Single-post mode: optional existing idempotency key to reuse for NeedsReconcile. */
  idempotencyKey?: string;
  /** Media artifacts produced in the workflow run (displayed for review, never uploaded as post body). */
  mediaArtifacts?: DraftArtifactWire[];
  /** True when the run contains only media drafts and no text craft draft. */
  pureMedia?: boolean;
  /** Multi-slot mode (Campaigns). When provided, renders per-slot preflight & results. */
  slots?: PublishSlotItem[];
  /** Single-post / single-platform hook invoked right before publish.post. */
  onBeforePost?: (idempotencyKey: string) => Promise<boolean | { ok: boolean; error?: string }>;
  /** Multi-platform hook invoked right before publish.post for a specific platform. */
  onBeforePostForPlatform?: (
    platform: string,
    idempotencyKey: string,
  ) => Promise<boolean | { ok: boolean; error?: string }>;
  onClose: () => void;
  /** Legacy single-post callback (used when publishing a single platform). */
  onPublished?: (result: PublishPostResult) => void;
  /** Multi-platform callback invoked independently for each succeeded platform. */
  onPlatformPublished?: (platform: string, result: PublishPostResult) => void;
  onSlotPublished?: (slotId: string, result: PublishPostResult) => void;
  /** Legacy single-post error callback (never called for preflight errors). */
  onError?: (info: PublishErrorInfo) => void;
  /** Multi-platform error callback invoked independently for each failed platform. */
  onPlatformError?: (platform: string, info: PublishErrorInfo) => void;
}

type SlotErrorState = {
  kind?: string;
  message: string;
  recordId?: string;
  code?: number;
  isConflict?: boolean;
  retryAfter?: number;
  rateLimitReset?: number;
  manualReauth?: boolean;
  alreadyPublished?: PublishAlreadyPublished;
};

type PlatformRuntime = {
  idempotencyKey: string;
  loading: boolean;
  publishing: boolean;
  resolving: boolean;
  draftText: string;
  draftUpdatedAt?: string;
  preflight: PublishPreflightResult | null;
  preflightError: string | null;
  allowDuplicate: boolean;
  publishMode: "publish" | "draft";
  targetId: string;
  titleText: string;
  tagsText: string;
  mediaUrl: string;
  carouselMode: boolean;
  aiDisclosureSelected: boolean;
  privacyStatus: string;
  disableComment: boolean;
  disableDuet: boolean;
  disableStitch: boolean;
  genre: string;
  tiktokCreatorInfo?: TikTokCreatorInfoWire | null;
  whatsappRecipients: string;
  whatsappOptInConfirmed: boolean;
  substackCopyNotice: string;
  podcastCopyNotice: string;
  podcastSeason: string;
  podcastEpisode: string;
  result: PublishPostResult | null;
  error: SlotErrorState | null;
};

type SlotRuntime = {
  selected: boolean;
  mediaArtifacts?: DraftArtifactWire[];
  platforms: Record<string, PlatformRuntime>;
};

const THREADS_CAROUSEL_MIN = 2;
const THREADS_CAROUSEL_MAX = 20;

function parsePositiveIntInput(raw: string, label: string): { value?: number; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  if (!/^\d+$/.test(trimmed)) {
    return { error: `${label} must be a positive whole number.` };
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 1 || num > 4294967295) {
    return { error: `${label} must be a positive whole number.` };
  }
  return { value: num };
}

function parsePublicMediaUrls(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function isValidPublicHttpsUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return false;
    if (parsed.port && parsed.port !== "443") return false;
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host === "localhost" ||
      host.endsWith(".local") ||
      host.endsWith(".localhost") ||
      host.endsWith(".internal") ||
      !host.includes(".")
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function getThreadsMediaPayload(rt: Pick<PlatformRuntime, "mediaUrl" | "carouselMode">): {
  isCarousel: boolean;
  urls: string[];
  validationError: string | null;
  payload: {
    content_format?: string;
    media_url?: string;
    media_urls?: string[];
  };
} {
  const urls = parsePublicMediaUrls(rt.mediaUrl);
  const isCarousel = rt.carouselMode || urls.length >= 2;
  if (isCarousel) {
    let validationError: string | null = null;
    if (urls.length < THREADS_CAROUSEL_MIN || urls.length > THREADS_CAROUSEL_MAX) {
      validationError = `Threads carousel requires ${THREADS_CAROUSEL_MIN} to ${THREADS_CAROUSEL_MAX} public HTTPS URLs (got ${urls.length}).`;
    } else if (urls.some((u) => !isValidPublicHttpsUrl(u))) {
      validationError = "Each Threads carousel URL must be a public HTTPS URL on port 443.";
    }
    return {
      isCarousel: true,
      urls,
      validationError,
      payload: {
        content_format: "carousel",
        media_urls: urls,
      },
    };
  }
  return {
    isCarousel: false,
    urls,
    validationError: null,
    payload: {
      media_url: urls[0] || undefined,
    },
  };
}

function makeIdempotencyKey(prefix = "pub"): string {
  const c = typeof globalThis !== "undefined" ? (globalThis as { crypto?: Crypto }).crypto : undefined;
  if (c && typeof c.randomUUID === "function") {
    return `${prefix}-${c.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function fallbackErrorMessageForKind(kind: string | undefined, platform: string, retryAfter?: number): string {
  const isX = platform === "x";
  switch (kind) {
    case "not_connected":
      return isX
        ? "X is not connected. Connect your account in Persona before publishing."
        : "Bluesky is not connected. Connect your account in Persona before publishing.";
    case "credential_store_unavailable":
      return "Credential store unavailable. Please try again later.";
    case "network":
      return isX
        ? "Could not reach X before sending. Check your connection and try again."
        : "Could not reach Bluesky before sending. Check your connection and try again.";
    case "unknown_outcome":
      return isX
        ? "The publish outcome is uncertain. Check X before retrying to avoid duplicate posts."
        : "The publish outcome is uncertain. Verify on Bluesky before retrying.";
    case "auth_expired":
      return isX
        ? "Your X authorization expired. Reconnect X in Persona and try again."
        : "Your Bluesky session expired. Reconnect Bluesky in Persona and try again.";
    case "access_denied":
      return "X denied this request for your developer app. Check the app's permissions and access settings.";
    case "credits_depleted":
      return "Your X API credits are depleted. Add credits in the X Developer Console and try again.";
    case "rate_limited":
      return retryAfter !== undefined
        ? `${isX ? "X" : "Bluesky"} rate-limited this request. Wait ${retryAfter} seconds and try again.`
        : `${isX ? "X" : "Bluesky"} rate-limited this request. Wait a moment and try again.`;
    case "content_rejected":
      return isX
        ? "X rejected this post content. Edit the text and try again."
        : "Bluesky rejected this post content. Edit the text and try again.";
    case "already_published":
      return "This post was already published.";
    case "in_progress":
      return "A publish attempt is already in progress.";
    case "draft_changed":
      return "The draft changed since preflight ran. Refresh and try again.";
    case "history_corrupt":
      return "Publish history is corrupted. Repair publish history before continuing.";
    default:
      return "Publish failed. Please try again.";
  }
}

function extractErrorState(err: unknown, platform: string): SlotErrorState {
  if (err instanceof BridgeCallError) {
    const data = err.data && typeof err.data === "object" ? (err.data as Record<string, unknown>) : null;
    const kind = typeof data?.kind === "string" ? data.kind : undefined;
    const recordId = typeof data?.record_id === "string" && data.record_id.trim() ? data.record_id : undefined;
    const retryAfter = typeof data?.retry_after === "number" ? data.retry_after : undefined;
    const rateLimitReset = typeof data?.rate_limit_reset === "number" ? data.rate_limit_reset : undefined;
    const manualReauth = data?.manual_reauth === true;
    const rawMsg =
      (err.rawMessage && err.rawMessage.trim()) ||
      (kind ? fallbackErrorMessageForKind(kind, platform, retryAfter) : "") ||
      (err.message && err.message.trim()) ||
      "Publish failed. Please try again.";
    const message =
      kind === "rate_limited" && retryAfter !== undefined && !rawMsg.includes(String(retryAfter))
        ? `${rawMsg} (retry after ${retryAfter}s)`
        : rawMsg;
    const isConflict =
      err.code === -32602 && !kind && /idempotency_key|conflict|different draft_id/i.test(rawMsg);
    const alreadyPublished: PublishAlreadyPublished | undefined =
      kind === "already_published"
        ? {
            url: typeof data?.url === "string" ? data.url : null,
            uri: typeof data?.uri === "string" ? data.uri : null,
            published_at: typeof data?.published_at === "string" ? data.published_at : "",
            record_id: recordId,
          }
        : undefined;
    return {
      kind,
      message,
      recordId,
      code: err.code,
      isConflict,
      retryAfter,
      rateLimitReset,
      manualReauth,
      alreadyPublished,
    };
  }
  if (err instanceof Error && err.message.trim()) {
    return { message: err.message };
  }
  return { message: "Publish failed. Please try again." };
}

function isBlockingWithoutDuplicate(pf: PublishPreflightResult | null): boolean {
  if (!pf) return true;
  return pf.checks.some((c) => c.level === "block" && !c.ok && c.id !== "duplicate");
}

function hasDuplicateCheck(pf: PublishPreflightResult | null): boolean {
  return Boolean(pf?.already_published || pf?.checks.some((c) => c.id === "duplicate" && !c.ok));
}

function postHref(target: { url?: string | null; uri?: string | null }): string | null {
  if (target.url && /^https:\/\//.test(target.url)) return target.url;
  return null;
}

function getLivePlatforms(platforms: string[]): string[] {
  return Array.from(new Set(platforms.filter((p) => isPlatformLiveConnectable(p))));
}

function isLegacyErrorState(rt: PlatformRuntime | undefined): boolean {
  return Boolean(rt?.error && rt.error.kind !== "unknown_outcome");
}

export function PublishConfirmModal({
  id = "publishConfirmModal",
  title = "Confirm & Publish",
  platforms = ["bluesky"],
  draftId,
  postTitle,
  previewText = "",
  previewTextByPlatform,
  usingPlatformOverride = false,
  overridePlatforms,
  idempotencyKey,
  mediaArtifacts = [],
  pureMedia = false,
  slots,
  onBeforePost,
  onBeforePostForPlatform,
  onClose,
  onPublished,
  onPlatformPublished,
  onSlotPublished,
  onError,
  onPlatformError,
}: PublishConfirmModalProps) {
  const dispatch = useWorkbenchDispatchOptional();
  const socialCtx = useSocialStatusOptional();
  const isBatch = Array.isArray(slots);
  // Optional default-OFF realistic AI media toggle (hidden on plain-text posts).
  const [containsRealisticAiMedia, setContainsRealisticAiMedia] = useState(false);

  const normalizedSlots: PublishSlotItem[] = useMemo(() => {
    if (slots) return slots;
    return [
      {
        slotId: "__single__",
        title: postTitle || "Untitled post",
        platforms,
        draftId,
        draftText: previewText,
        mediaArtifacts: mediaArtifacts.length > 0 ? mediaArtifacts : undefined,
      },
    ];
  }, [slots, postTitle, platforms, draftId, previewText, mediaArtifacts]);

  const overrideSet = useMemo(() => {
    if (overridePlatforms) return new Set(overridePlatforms);
    if (usingPlatformOverride) return new Set(["bluesky"]);
    return new Set<string>();
  }, [overridePlatforms, usingPlatformOverride]);

  const resolveInitialTextForPlatform = useCallback(
    (slot: PublishSlotItem, pid: string): string => {
      if (!isBatch && previewTextByPlatform && pid in previewTextByPlatform) {
        return previewTextByPlatform[pid] ?? "";
      }
      return slot.draftText ?? previewText ?? "";
    },
    [isBatch, previewText, previewTextByPlatform],
  );

  const [runtimeMap, setRuntimeMap] = useState<Record<string, SlotRuntime>>(() => {
    const initial: Record<string, SlotRuntime> = {};
    for (const slot of normalizedSlots) {
      const livePlats = getLivePlatforms(slot.platforms);
      const platformStates: Record<string, PlatformRuntime> = {};
      for (const pid of livePlats) {
        const reuseProvidedKey = !isBatch && idempotencyKey && livePlats.length === 1;
        platformStates[pid] = {
          idempotencyKey: reuseProvidedKey ? idempotencyKey : makeIdempotencyKey(`pub-${pid}`),
          loading: Boolean(slot.draftId),
          publishing: false,
          resolving: false,
          draftText: resolveInitialTextForPlatform(slot, pid),
          draftUpdatedAt: slot.draftUpdatedAt,
          preflight: null,
          preflightError: null,
          allowDuplicate: false,
          publishMode: "publish",
          targetId: socialCtx?.accounts[pid]?.targets?.[0]?.id ?? "",
          titleText: slot.title ?? "",
          tagsText: "",
          mediaUrl: "",
          carouselMode: false,
          aiDisclosureSelected: false,
          privacyStatus:
            pid === "youtube" ? "private" : pid === "soundcloud" ? "public" : "",
          disableComment: false,
          disableDuet: false,
          disableStitch: false,
          genre: "",
          tiktokCreatorInfo: null,
          whatsappRecipients: "",
          whatsappOptInConfirmed: false,
          substackCopyNotice: "",
          podcastCopyNotice: "",
          podcastSeason: "",
          podcastEpisode: "",
          result: null,
          error: null,
        };
      }
      initial[slot.slotId] = {
        selected: true,
        mediaArtifacts: slot.mediaArtifacts,
        platforms: platformStates,
      };
    }
    return initial;
  });

  const [batchPublishing, setBatchPublishing] = useState(false);
  const mountedRef = useRef(true);
  const runtimeRef = useRef(runtimeMap);
  runtimeRef.current = runtimeMap;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const patchPlatform = useCallback(
    (slotId: string, pid: string, patch: Partial<PlatformRuntime>) => {
      if (!mountedRef.current) return;
      setRuntimeMap((prev) => {
        const slot = prev[slotId];
        const cur = slot?.platforms[pid];
        if (!slot || !cur) return prev;
        return {
          ...prev,
          [slotId]: {
            ...slot,
            platforms: {
              ...slot.platforms,
              [pid]: { ...cur, ...patch },
            },
          },
        };
      });
    },
    [],
  );

  const patchSlotSelected = useCallback((slotId: string, selected: boolean) => {
    if (!mountedRef.current) return;
    setRuntimeMap((prev) => {
      const slot = prev[slotId];
      if (!slot) return prev;
      return { ...prev, [slotId]: { ...slot, selected } };
    });
  }, []);

  const effectiveMediaArtifacts = useMemo(() => {
    if (mediaArtifacts.length > 0) return mediaArtifacts;
    const loaded: DraftArtifactWire[] = [];
    for (const slot of normalizedSlots) {
      const slotArts = runtimeMap[slot.slotId]?.mediaArtifacts ?? slot.mediaArtifacts ?? [];
      for (const art of slotArts) {
        if (!loaded.some((existing) => existing.artifact_id === art.artifact_id)) {
          loaded.push(art);
        }
      }
    }
    return loaded;
  }, [mediaArtifacts, normalizedSlots, runtimeMap]);

  const hasMediaContext = effectiveMediaArtifacts.length > 0;
  const aiMediaKind = useMemo(() => {
    if (!hasMediaContext || !containsRealisticAiMedia) return "text_only" as const;
    const first = effectiveMediaArtifacts[0]?.form;
    if (first === "video") return "realistic_video" as const;
    if (first === "audio") return "realistic_audio" as const;
    return "realistic_image" as const;
  }, [containsRealisticAiMedia, effectiveMediaArtifacts, hasMediaContext]);

  const localArtifactForPlatform = useCallback(
    (pid: string, mediaUrl: string, slotArtifacts: DraftArtifactWire[]): DraftArtifactWire | undefined => {
      if (mediaUrl.trim() || slotArtifacts.length === 0) return undefined;
      if (pid === "facebook") {
        return slotArtifacts.find((a) => a.form === "image" || a.form === "video");
      }
      if (
        pid === "instagram" ||
        pid === "youtube" ||
        pid === "kuaishou" ||
        pid === "bilibili"
      ) {
        return slotArtifacts.find((a) => a.form === "video");
      }
      if (pid === "tiktok" || pid === "douyin" || pid === "rednote" || pid === "wechat") {
        return slotArtifacts.find((a) => a.form === "video" || a.form === "image");
      }
      if (pid === "soundcloud" || pid === "ximalaya") {
        return slotArtifacts.find((a) => a.form === "audio");
      }
      if (pid === "vk") {
        return slotArtifacts.find((a) => a.form === "image" || a.form === "video");
      }
      if (pid === "whatsapp_business") {
        return slotArtifacts.find((a) => a.form === "image" || a.form === "video" || a.form === "audio");
      }
      if (pid === "wechatmp" || pid === "weibo" || pid === "toutiao" || pid === "zhihu") {
        return slotArtifacts.find((a) => a.form === "image");
      }
      return undefined;
    },
    [],
  );

  const runPreflightForSlot = useCallback(
    async (slot: PublishSlotItem) => {
      const livePlats = getLivePlatforms(slot.platforms);
      if (livePlats.length === 0) return;
      if (!slot.draftId) {
        for (const pid of livePlats) {
          patchPlatform(slot.slotId, pid, {
            loading: false,
            preflight: null,
            preflightError: "Bind a saved draft before publishing.",
          });
        }
        return;
      }

      let sharedLoadedText = stripCharCountAnnotations(slot.draftText ?? "");
      let sharedUpdatedAt = slot.draftUpdatedAt;
      let sharedArtifacts: DraftArtifactWire[] =
        runtimeRef.current[slot.slotId]?.mediaArtifacts ??
        slot.mediaArtifacts ??
        (isBatch ? [] : mediaArtifacts);
      const needsTextOrTimestamp = !sharedLoadedText || !sharedUpdatedAt;
      const needsArtifacts = sharedArtifacts.length === 0;
      if (needsTextOrTimestamp || needsArtifacts) {
        try {
          const loaded = await draftRead({ draft_id: slot.draftId });
          if (needsTextOrTimestamp) {
            if (isBatch) {
              sharedLoadedText = stripCharCountAnnotations(loaded.text);
            } else if (!sharedLoadedText) {
              sharedLoadedText = stripCharCountAnnotations(loaded.text);
            }
            sharedUpdatedAt = loaded.updated_at;
          }
          if (sharedArtifacts.length === 0 && loaded.artifacts && loaded.artifacts.length > 0) {
            sharedArtifacts = loaded.artifacts;
            const currentSlot = runtimeRef.current[slot.slotId];
            if (currentSlot) {
              runtimeRef.current = {
                ...runtimeRef.current,
                [slot.slotId]: {
                  ...currentSlot,
                  mediaArtifacts: sharedArtifacts,
                },
              };
            }
            if (mountedRef.current) {
              setRuntimeMap((prev) => {
                const prevSlot = prev[slot.slotId];
                if (!prevSlot) return prev;
                return {
                  ...prev,
                  [slot.slotId]: {
                    ...prevSlot,
                    mediaArtifacts: sharedArtifacts,
                  },
                };
              });
            }
          }
        } catch {
          // Let publishPreflight report the canonical missing/unreadable draft check.
        }
      }

      // Run preflight checks with bounded concurrency (max 4 in flight).
      const CONCURRENCY = 4;
      for (let i = 0; i < livePlats.length; i += CONCURRENCY) {
        const chunk = livePlats.slice(i, i + CONCURRENCY);
        await Promise.all(
          chunk.map(async (pid) => {
            const hasOverride = !isBatch && overrideSet.has(pid);
            const overrideText = resolveInitialTextForPlatform(slot, pid);
            const cur = runtimeRef.current[slot.slotId]?.platforms[pid];
            patchPlatform(slot.slotId, pid, { loading: true, preflightError: null, error: null });
            try {
              const localArt = localArtifactForPlatform(pid, cur?.mediaUrl ?? "", sharedArtifacts);
              const mediaPayload =
                pid === "threads"
                  ? getThreadsMediaPayload({
                      mediaUrl: cur?.mediaUrl ?? "",
                      carouselMode: cur?.carouselMode ?? false,
                    }).payload
                  : { media_url: cur?.mediaUrl?.trim() || undefined };
              const pf = await publishPreflight({
                platform: pid,
                draft_id: slot.draftId,
                text: hasOverride ? overrideText : undefined,
                title: cur?.titleText?.trim() || slot.title || undefined,
                tags: cur?.tagsText
                  ? cur.tagsText.split(",").map((t) => t.trim()).filter(Boolean)
                  : undefined,
                target_id: cur?.targetId || undefined,
                publish_mode: cur?.publishMode ?? "publish",
                ai_media_kind: aiMediaKind,
                ai_disclosure_selected: cur?.aiDisclosureSelected ?? false,
                privacy_status: cur?.privacyStatus || undefined,
                genre: cur?.genre.trim() || undefined,
                ...mediaPayload,
                ...(localArt
                  ? {
                      media_artifact_id: localArt.artifact_id,
                      media_mime: localArt.mime,
                      media_bytes: localArt.bytes,
                    }
                  : {}),
              });
              patchPlatform(slot.slotId, pid, {
                loading: false,
                preflight: pf,
                draftText: hasOverride ? overrideText : sharedLoadedText,
                draftUpdatedAt: pf.draft_updated_at ?? sharedUpdatedAt,
              });
            } catch (err) {
              const parsed = extractErrorState(err, pid);
              patchPlatform(slot.slotId, pid, {
                loading: false,
                preflight: null,
                preflightError: parsed.message,
              });
            }
          }),
        );
      }
    },
    [aiMediaKind, isBatch, localArtifactForPlatform, mediaArtifacts, overrideSet, patchPlatform, resolveInitialTextForPlatform],
  );

  // Re-evaluate preflight AI disclosure hints when the user toggles the realistic AI media switch.
  const prevAiToggleRef = useRef(containsRealisticAiMedia);
  useEffect(() => {
    if (prevAiToggleRef.current === containsRealisticAiMedia) return;
    prevAiToggleRef.current = containsRealisticAiMedia;
    for (const slot of normalizedSlots) {
      void runPreflightForSlot(slot);
    }
  }, [containsRealisticAiMedia, normalizedSlots, runPreflightForSlot]);
  const preflightStartedRef = useRef(false);
  useEffect(() => {
    if (preflightStartedRef.current) return;
    preflightStartedRef.current = true;
    for (const slot of normalizedSlots) {
      void runPreflightForSlot(slot);
    }
  }, [normalizedSlots, runPreflightForSlot]);

  // Auto-fetch TikTok creator_info/query when a TikTok slot is displayed.
  useEffect(() => {
    for (const slot of normalizedSlots) {
      const livePlats = getLivePlatforms(slot.platforms);
      if (!livePlats.includes("tiktok")) continue;
      if (runtimeRef.current[slot.slotId]?.platforms.tiktok?.tiktokCreatorInfo) continue;
      void socialProbePermissions({ platform: "tiktok" })
        .then((res) => {
          if (!mountedRef.current || !res.creator_info) return;
          patchPlatform(slot.slotId, "tiktok", {
            tiktokCreatorInfo: res.creator_info,
            disableComment: res.creator_info.comment_disabled ?? false,
            disableDuet: res.creator_info.duet_disabled ?? false,
            disableStitch: res.creator_info.stitch_disabled ?? false,
          });
        })
        .catch(() => {
          // Non-fatal: user can still see preflight warnings.
        });
    }
  }, [normalizedSlots, patchPlatform]);

  const canPlatformPublish = (
    slot: PublishSlotItem,
    slotRt: SlotRuntime | undefined,
    pid: string,
    opts?: { allowUnknownRetry?: boolean },
  ): boolean => {
    const rt = slotRt?.platforms[pid];
    if (!slotRt || !slotRt.selected || !rt) return false;
    if (rt.loading || rt.publishing || rt.resolving || rt.result) return false;
    if (!slot.draftId || !isPlatformLiveConnectable(pid)) return false;
    if (rt.preflightError || !rt.preflight) return false;
    if (isBlockingWithoutDuplicate(rt.preflight)) return false;
    if (hasDuplicateCheck(rt.preflight) && !rt.allowDuplicate) return false;
    if (!rt.draftUpdatedAt) return false;
    if (pid === "threads" && getThreadsMediaPayload(rt).validationError) return false;
    if (pid === "apple_podcasts") {
      if (parsePositiveIntInput(rt.podcastSeason, "Season").error) return false;
      if (parsePositiveIntInput(rt.podcastEpisode, "Episode").error) return false;
    }
    // TikTok Direct Post Audit: explicit privacy_level selection required with NO default.
    if (pid === "tiktok" && !rt.privacyStatus.trim()) return false;
    // WhatsApp Business: require explicit billing + opt-in confirmation and <= 50 recipients.
    if (pid === "whatsapp_business") {
      if (!rt.whatsappOptInConfirmed) return false;
      const recipientCount = rt.whatsappRecipients
        .split(/[,;\n]+/)
        .map((s) => s.trim())
        .filter(Boolean).length;
      if (recipientCount > 50) return false;
    }
    // Never auto-include uncertain outcomes for non-ATProto platforms in the generic submit/retry button.
    if (pid !== "bluesky" && rt.error?.kind === "unknown_outcome" && !opts?.allowUnknownRetry) {
      return false;
    }
    return true;
  };

  const publishOnePlatform = async (
    slot: PublishSlotItem,
    pid: string,
    opts?: { resolveUnknown?: "retry" },
  ) => {
    const rt = runtimeMap[slot.slotId]?.platforms[pid];
    if (!rt || !slot.draftId || !rt.draftUpdatedAt || rt.publishing || rt.resolving) return;
    const livePlats = getLivePlatforms(slot.platforms);
    const isMultiPlatform = livePlats.length > 1;
    const hasOverride = !isBatch && overrideSet.has(pid);

    if (!isBatch) {
      const hook = onBeforePostForPlatform
        ? () => onBeforePostForPlatform(pid, rt.idempotencyKey)
        : !isMultiPlatform && onBeforePost
          ? () => onBeforePost(rt.idempotencyKey)
          : null;
      if (hook) {
        patchPlatform(slot.slotId, pid, { publishing: true, error: null });
        try {
          const verdict = await hook();
          const allowed = typeof verdict === "boolean" ? verdict : verdict?.ok === true;
          if (!allowed) {
            const msg =
              (typeof verdict === "object" && verdict?.error) ||
              "Could not save publish state before sending. Publish was aborted.";
            patchPlatform(slot.slotId, pid, {
              publishing: false,
              error: { message: msg },
            });
            return;
          }
        } catch (err) {
          patchPlatform(slot.slotId, pid, {
            publishing: false,
            error: extractErrorState(err, pid),
          });
          return;
        }
      } else {
        patchPlatform(slot.slotId, pid, { publishing: true, error: null });
      }
    } else {
      patchPlatform(slot.slotId, pid, { publishing: true, error: null });
    }

    try {
      const slotArtifacts =
        runtimeRef.current[slot.slotId]?.mediaArtifacts ??
        slot.mediaArtifacts ??
        (isBatch ? [] : mediaArtifacts);
      const localArt = localArtifactForPlatform(pid, rt.mediaUrl, slotArtifacts);
      const mediaPayload =
        pid === "threads"
          ? getThreadsMediaPayload(rt).payload
          : { media_url: rt.mediaUrl.trim() || undefined };
      const res = await publishPost({
        platform: pid,
        draft_id: slot.draftId,
        text: hasOverride ? rt.draftText : undefined,
        draft_updated_at: rt.draftUpdatedAt,
        idempotency_key: rt.idempotencyKey,
        allow_duplicate: rt.allowDuplicate || undefined,
        title: rt.titleText.trim() || slot.title || undefined,
        tags: rt.tagsText
          ? rt.tagsText.split(",").map((t) => t.trim()).filter(Boolean)
          : undefined,
        target_id: rt.targetId || undefined,
        publish_mode:
          socialCtx?.accounts[pid]?.authMode === "import_only" ? "export" : rt.publishMode,
        ai_media_kind: aiMediaKind,
        ai_disclosure_selected: rt.aiDisclosureSelected,
        privacy_status: rt.privacyStatus || undefined,
        ...(pid === "tiktok"
          ? {
              privacy_level: rt.privacyStatus || undefined,
              disable_comment: rt.disableComment,
              disable_duet: rt.disableDuet,
              disable_stitch: rt.disableStitch,
            }
          : {}),
        ...(pid === "soundcloud" && rt.genre.trim()
          ? { genre: rt.genre.trim() }
          : {}),
        ...(pid === "whatsapp_business" && rt.whatsappRecipients.trim()
          ? { destination_url: rt.whatsappRecipients.trim() }
          : {}),
        ...(pid === "apple_podcasts"
          ? {
              ...(parsePositiveIntInput(rt.podcastSeason, "Season").value != null
                ? { podcast_season: parsePositiveIntInput(rt.podcastSeason, "Season").value }
                : {}),
              ...(parsePositiveIntInput(rt.podcastEpisode, "Episode").value != null
                ? { podcast_episode: parsePositiveIntInput(rt.podcastEpisode, "Episode").value }
                : {}),
            }
          : {}),
        ...mediaPayload,
        ...(localArt
          ? {
              media_artifact_id: localArt.artifact_id,
              media_mime: localArt.mime,
              media_bytes: localArt.bytes,
            }
          : {}),
        ...(opts?.resolveUnknown ? { resolve_unknown: opts.resolveUnknown } : {}),
      });
      if (res.status === "exported_to_studio") {
        if (res.formatted_text && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(res.formatted_text).catch(() => {});
        }
        if (res.manual_import_url) {
          void openExternalUrl(res.manual_import_url).catch(() => {});
        }
      }
      patchPlatform(slot.slotId, pid, { publishing: false, result: res, error: null });
      if (isBatch) {
        onSlotPublished?.(slot.slotId, res);
      } else if (isMultiPlatform) {
        onPlatformPublished?.(pid, res);
      } else if (onPlatformPublished) {
        onPlatformPublished(pid, res);
      } else {
        onPublished?.(res);
      }
    } catch (err) {
      const parsed = extractErrorState(err, pid);
      patchPlatform(slot.slotId, pid, {
        publishing: false,
        error: parsed,
        preflight:
          parsed.alreadyPublished && rt.preflight
            ? { ...rt.preflight, already_published: parsed.alreadyPublished }
            : rt.preflight,
      });
      if (!isBatch) {
        const info: PublishErrorInfo = {
          kind: parsed.kind,
          message: parsed.message,
          recordId: parsed.recordId,
          idempotencyKey: rt.idempotencyKey,
          code: parsed.code,
          isConflict: parsed.isConflict,
          platform: pid,
        };
        if (isMultiPlatform) {
          onPlatformError?.(pid, info);
        } else if (onPlatformError) {
          onPlatformError(pid, info);
        } else {
          onError?.(info);
        }
      }
    }
  };

  const resolveXUnknownAsPublished = async (slot: PublishSlotItem, pid: string) => {
    const rt = runtimeMap[slot.slotId]?.platforms[pid];
    if (!rt || !rt.error?.recordId || rt.resolving || rt.publishing) return;
    const livePlats = getLivePlatforms(slot.platforms);
    const isMultiPlatform = livePlats.length > 1;
    patchPlatform(slot.slotId, pid, { resolving: true });
    try {
      const res = await publishResolveUnknown({
        record_id: rt.error.recordId,
        resolution: "mark_published",
      });
      patchPlatform(slot.slotId, pid, { resolving: false, result: res, error: null });
      if (isBatch) {
        onSlotPublished?.(slot.slotId, res);
      } else if (isMultiPlatform) {
        onPlatformPublished?.(pid, res);
      } else if (onPlatformPublished) {
        onPlatformPublished(pid, res);
      } else {
        onPublished?.(res);
      }
    } catch (err) {
      const parsed = extractErrorState(err, pid);
      patchPlatform(slot.slotId, pid, {
        resolving: false,
        error: {
          ...rt.error,
          message: parsed.message,
        },
      });
    }
  };

  const publishReadySlots = async () => {
    if (batchPublishing) return;
    setBatchPublishing(true);
    try {
      for (const slot of normalizedSlots) {
        const slotRt = runtimeMap[slot.slotId];
        for (const pid of getLivePlatforms(slot.platforms)) {
          if (canPlatformPublish(slot, slotRt, pid)) {
            await publishOnePlatform(slot, pid);
          }
        }
      }
    } finally {
      if (mountedRef.current) setBatchPublishing(false);
    }
  };

  const openPersonaSettings = () => {
    onClose();
    dispatch?.({ type: "nav/set", nav: "persona" });
    navigateTo("persona");
  };

  const allTargets = normalizedSlots.flatMap((slot) =>
    getLivePlatforms(slot.platforms).map((pid) => ({ slot, pid })),
  );
  const readyCount = allTargets.filter(({ slot, pid }) =>
    canPlatformPublish(slot, runtimeMap[slot.slotId], pid),
  ).length;
  const anyPublishing =
    batchPublishing ||
    allTargets.some(({ slot, pid }) => {
      const rt = runtimeMap[slot.slotId]?.platforms[pid];
      return Boolean(rt?.publishing || rt?.resolving);
    });
  const anyLoading = allTargets.some(
    ({ slot, pid }) => Boolean(runtimeMap[slot.slotId]?.platforms[pid]?.loading),
  );
  const selectedTargets = allTargets.filter(({ slot }) => runtimeMap[slot.slotId]?.selected);
  const allSucceeded =
    selectedTargets.length > 0 &&
    selectedTargets.every(({ slot, pid }) => Boolean(runtimeMap[slot.slotId]?.platforms[pid]?.result));
  const hasSingleRetryableError =
    !isBatch &&
    allTargets.some(({ slot, pid }) => isLegacyErrorState(runtimeMap[slot.slotId]?.platforms[pid]));

  const renderPlatformSection = (slot: PublishSlotItem, slotRt: SlotRuntime, pid: string, multiLive: boolean) => {
    const rt = slotRt.platforms[pid];
    if (!rt) return null;
    const isX = pid === "x";
    const platName = PLATFORM_NAME[pid] ?? pid;
    const pf = rt.preflight;
    const isExpired = pf?.connection === "expired" || rt.error?.kind === "auth_expired";
    const showConnectBtn =
      pf?.connection === "disconnected" ||
      pf?.connection === "unreachable" ||
      pf?.connection === "expired" ||
      rt.error?.kind === "not_connected" ||
      rt.error?.kind === "unreachable" ||
      rt.error?.kind === "auth_expired";
    const dupInfo = rt.error?.alreadyPublished ?? pf?.already_published;
    const dupHref = dupInfo ? postHref(dupInfo) : null;
    const pubHref = rt.result ? postHref(rt.result) : null;
    const hasOverride = !isBatch && overrideSet.has(pid);
    const isWeighted = pf?.length_unit === "weighted";
    const isUnknownOutcome = pid !== "bluesky" && rt.error?.kind === "unknown_outcome";
    const desc = socialCtx?.getDescriptor(pid);
    const connTargets = socialCtx?.accounts[pid]?.targets ?? [];

    return (
      <div
        key={pid}
        className="od-stack"
        data-testid={multiLive ? `publish-platform-${slot.slotId}-${pid}` : undefined}
        style={
          multiLive
            ? ({
                "--od-gap": "6px",
                paddingTop: "8px",
                borderTop: "1px solid var(--rule-soft)",
              } as CSSProperties)
            : ({ "--od-gap": "6px" } as CSSProperties)
        }
      >
        {multiLive ? (
          <div className="od-cluster" style={{ "--od-gap": "6px", fontSize: 12 } as CSSProperties}>
            <PlatformMark id={pid} size={11} />
            <strong>{platName}</strong>
          </div>
        ) : null}

        {hasOverride ? (
          <div
            className="badge-pill badge-sky"
            data-testid={multiLive ? `publish-override-notice-${pid}` : "publish-override-notice"}
            style={{ alignSelf: "flex-start" }}
          >
            Publishing {platName} adapted copy (draft body is not overwritten)
          </div>
        ) : null}

        {pf?.account?.handle ? (
          <div
            style={{ fontSize: 12, color: "var(--ink-muted)" }}
            data-testid={multiLive ? `publish-account-${slot.slotId}-${pid}` : `publish-account-${slot.slotId}`}
          >
            {platName} account: <strong>@{pf.account.handle}</strong>
          </div>
        ) : null}

        {slot.draftId ? (
          <div
            data-testid={multiLive ? `publish-preview-${slot.slotId}-${pid}` : `publish-preview-${slot.slotId}`}
            style={{
              fontSize: 12.5,
              whiteSpace: "pre-wrap",
              padding: "8px 10px",
              borderRadius: 8,
              border: "1px solid var(--rule-soft)",
              background: "var(--ground-subtle)",
            }}
          >
            {rt.draftText || previewText || "(Empty draft text)"}
          </div>
        ) : (
          <div
            data-testid={`publish-unbound-${slot.slotId}`}
            style={{ fontSize: 12, color: "var(--danger, #c62828)" }}
          >
            No saved draft bound. Bind a saved draft before publishing.
          </div>
        )}

        {isX && effectiveMediaArtifacts.length > 0 && !pf?.checks.some((c) => c.id === "media_not_attached") ? (
          <div
            data-testid="publish-x-media-notice"
            style={{ fontSize: 11.5, color: "var(--amber, #9a6700)" }}
          >
            Warning: Media is not attached to X posts in this release.
          </div>
        ) : null}

        {rt.loading ? (
          <div style={{ fontSize: 12, color: "var(--ink-muted)" }} data-testid="publish-preflight-loading">
            Running preflight checks...
          </div>
        ) : null}

        {rt.preflightError ? (
          <div style={{ fontSize: 12, color: "var(--danger, #c62828)" }} data-testid="publish-preflight-error">
            {rt.preflightError}
          </div>
        ) : null}

        {pf ? (
          <div className="od-stack" style={{ "--od-gap": "5px" } as CSSProperties} data-testid="publish-preflight-checks">
            <div className="od-cluster" style={{ "--od-gap": "10px", fontSize: 11.5, color: "var(--ink-muted)" } as CSSProperties}>
              <span data-testid={multiLive ? `publish-grapheme-count-${pid}` : "publish-grapheme-count"}>
                {pf.graphemes} / {pf.grapheme_limit} {isWeighted ? "weighted characters" : "graphemes"}
              </span>
              {!isWeighted && (pf.bytes > 2000 || pf.bytes > pf.byte_limit || pf.bytes !== pf.graphemes) ? (
                <span data-testid="publish-byte-count">
                  {pf.bytes} / {pf.byte_limit} bytes
                </span>
              ) : null}
              {pf.links.length > 0 ? (
                <span data-testid="publish-link-count">{pf.links.length} link(s)</span>
              ) : null}
            </div>
            {pf.estimated_cost ? (
              <div
                data-testid={multiLive ? `publish-x-estimated-cost-${pid}` : "publish-x-estimated-cost"}
                style={{ fontSize: 11.5, color: "var(--ink-muted)" }}
              >
                Estimated X API cost: <strong>${pf.estimated_cost.total_usd}</strong> (billed to your X developer account; advisory only)
              </div>
            ) : null}
            {hasMediaContext && containsRealisticAiMedia && pf.ai_disclosure_hint?.should_nudge ? (
              <div
                data-testid={`publish-ai-tip-${pid}`}
                style={{ fontSize: 11.5, color: "var(--amber, #9a6700)" }}
              >
                {pf.ai_disclosure_hint.message}
              </div>
            ) : null}
            {hasMediaContext && containsRealisticAiMedia && pf.ai_disclosure_hint?.supports_api_label ? (
              <label
                className="od-row"
                data-testid={`publish-ai-toggle-${pid}`}
                style={{ gap: 6, fontSize: 12, cursor: "pointer" }}
              >
                <input
                  type="checkbox"
                  checked={rt.aiDisclosureSelected}
                  disabled={rt.publishing}
                  onChange={(e) =>
                    patchPlatform(slot.slotId, pid, { aiDisclosureSelected: e.target.checked })
                  }
                />
                <span>Label as AI-generated on {platName} (optional)</span>
              </label>
            ) : null}
            {pid === "apple_podcasts" &&
            hasMediaContext &&
            containsRealisticAiMedia &&
            pf.ai_disclosure_hint?.should_nudge &&
            !pf.ai_disclosure_hint?.supports_api_label ? (
              <label
                className="od-row"
                data-testid="publish-ai-toggle-apple_podcasts"
                style={{ gap: 6, fontSize: 12, cursor: "pointer" }}
              >
                <input
                  type="checkbox"
                  checked={rt.aiDisclosureSelected}
                  disabled={rt.publishing}
                  onChange={(e) =>
                    patchPlatform(slot.slotId, pid, { aiDisclosureSelected: e.target.checked })
                  }
                />
                <span>Append AI audio disclosure to show notes (optional)</span>
              </label>
            ) : null}
            {pid === "whatsapp_business" ? (() => {
              const waRecipients = rt.whatsappRecipients
                .split(/[,;\n]+/)
                .map((s) => s.trim())
                .filter(Boolean);
              const sendModeLabel = rt.targetId.trim()
                ? `Approved Template (${rt.targetId.split("|")[0]})`
                : "24h Customer Session";
              return (
                <div
                  className="od-stack"
                  style={{ "--od-gap": "6px", fontSize: 12 } as CSSProperties}
                  data-testid="publish-whatsapp-fields"
                >
                  <div
                    data-testid="publish-whatsapp-billing-banner"
                    style={{
                      padding: "6px 8px",
                      borderRadius: 6,
                      border: "1px solid var(--amber, #9a6700)",
                      fontSize: 11.5,
                      color: "var(--amber, #9a6700)",
                    }}
                  >
                    Meta bills per delivered template message (Marketing/Utility/Auth). Only message
                    opted-in recipients. Public WhatsApp Channels have no official write API.
                  </div>
                  <div style={{ fontSize: 11.5, color: "var(--ink-muted)" }} data-testid="publish-whatsapp-mode">
                    Send mode: <strong>{sendModeLabel}</strong> · Recipients:{" "}
                    <strong>{waRecipients.length}</strong> / 50 max
                  </div>
                  <label htmlFor={`publish-wa-recipients-${slot.slotId}`}>
                    Recipient phone numbers (E.164 digits, comma-separated)
                  </label>
                  <input
                    id={`publish-wa-recipients-${slot.slotId}`}
                    data-testid="publish-whatsapp-recipients"
                    type="text"
                    value={rt.whatsappRecipients}
                    disabled={rt.publishing}
                    placeholder="14155552671, 447700900123"
                    onChange={(e) =>
                      patchPlatform(slot.slotId, pid, { whatsappRecipients: e.target.value })
                    }
                    style={{
                      width: "100%",
                      padding: "6px 8px",
                      fontSize: 12,
                      borderRadius: 6,
                      border: "1px solid var(--rule-soft)",
                      background: "var(--ground-subtle)",
                      color: "var(--ink-ui)",
                    }}
                  />
                  {waRecipients.length > 50 ? (
                    <div style={{ fontSize: 11.5, color: "var(--danger, #c62828)" }} data-testid="publish-whatsapp-cap-error">
                      Hard cap exceeded: manual sends are limited to 50 recipients per action.
                    </div>
                  ) : null}
                  <label
                    className="od-row"
                    data-testid="publish-whatsapp-optin-label"
                    style={{ gap: 6, fontSize: 11.5, cursor: "pointer" }}
                  >
                    <input
                      type="checkbox"
                      data-testid="publish-whatsapp-optin-checkbox"
                      checked={rt.whatsappOptInConfirmed}
                      disabled={rt.publishing}
                      onChange={(e) =>
                        patchPlatform(slot.slotId, pid, { whatsappOptInConfirmed: e.target.checked })
                      }
                    />
                    <span>I confirm all recipients have opted in and Meta per-message charges apply</span>
                  </label>
                </div>
              );
            })() : null}
            {pid === "substack" ? (() => {
              const rawText = (rt.draftText || "").trim();
              const noteTeaser =
                rawText.length <= 360 ? rawText : `${rawText.slice(0, 357)}...`;
              const copyValue = async (value: string, label: string) => {
                try {
                  if (navigator.clipboard?.writeText) {
                    await navigator.clipboard.writeText(value);
                  }
                  patchPlatform(slot.slotId, pid, { substackCopyNotice: `${label} copied` });
                } catch {
                  patchPlatform(slot.slotId, pid, {
                    substackCopyNotice: `Select and copy ${label.toLowerCase()} manually`,
                  });
                }
              };
              const subAccount = socialCtx?.accounts?.substack?.accountId?.trim() ?? "";
              const editorUrl =
                subAccount && /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(subAccount)
                  ? SUBSTACK_PUBLISH_URL.replace("://", `://${subAccount}.`)
                  : SUBSTACK_PUBLISH_URL;
              return (
                <div
                  className="od-stack"
                  style={{ "--od-gap": "6px", fontSize: 12 } as CSSProperties}
                  data-testid="publish-substack-assisted-export"
                >
                  <div style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>
                    Assisted Export (zero cookie risk): copy your formatted newsletter or Note teaser,
                    export locally with Confirm &amp; Publish, and paste into Substack.
                  </div>
                  <div className="od-row" style={{ gap: 6, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="pill-btn pill-light pill-sm"
                      data-testid="publish-substack-copy-md"
                      onClick={() => void copyValue(rawText, "Markdown")}
                    >
                      Copy Markdown
                    </button>
                    <button
                      type="button"
                      className="pill-btn pill-light pill-sm"
                      data-testid="publish-substack-copy-note"
                      onClick={() => void copyValue(noteTeaser, "Note teaser")}
                    >
                      Copy Note teaser
                    </button>
                    <button
                      type="button"
                      className="pill-btn pill-light pill-sm"
                      data-testid="publish-substack-open-editor"
                      onClick={() => void openExternalUrl(editorUrl).catch(() => {})}
                    >
                      Open Substack editor
                    </button>
                    <button
                      type="button"
                      className="pill-btn pill-light pill-sm"
                      data-testid="publish-substack-open-notes"
                      onClick={() =>
                        void openExternalUrl(SUBSTACK_NOTES_URL).catch(() => {})
                      }
                    >
                      Open Substack Notes
                    </button>
                  </div>
                  {rt.substackCopyNotice ? (
                    <div style={{ fontSize: 11, color: "var(--ink-muted)" }}>
                      {rt.substackCopyNotice}
                    </div>
                  ) : null}
                </div>
              );
            })() : null}
            {pid === "spotify" || pid === "apple_podcasts" ? (() => {
              const exported = rt.result?.podcast_export;
              const escapeXml = (s: string) =>
                s
                  .replace(/&/g, "&amp;")
                  .replace(/</g, "&lt;")
                  .replace(/>/g, "&gt;")
                  .replace(/"/g, "&quot;");
              const epTitle = (rt.titleText || slot.title || "Untitled Episode").trim();
              const baseNotes = (rt.draftText || "").trim();
              const disclosure =
                pid === "apple_podcasts" && rt.aiDisclosureSelected
                  ? "\n\nAI Disclosure: This episode includes AI-generated or synthetic audio."
                  : "";
              const previewNotes = `${baseNotes}${disclosure}`.replaceAll("]]>", "]]]]><![CDATA[>");
              const enclosureUrl = (rt.mediaUrl || "").trim();
              const seasonCheck = parsePositiveIntInput(rt.podcastSeason, "Season");
              const episodeCheck = parsePositiveIntInput(rt.podcastEpisode, "Episode");
              const itemXmlPreview = [
                "  <item>",
                `    <title>${escapeXml(epTitle)}</title>`,
                `    <description><![CDATA[${previewNotes}]]></description>`,
                enclosureUrl
                  ? `    <enclosure url="${escapeXml(enclosureUrl)}" length="0" type="audio/mpeg" />`
                  : null,
                "    <itunes:explicit>false</itunes:explicit>",
                pid === "apple_podcasts" && seasonCheck.value != null
                  ? `    <itunes:season>${seasonCheck.value}</itunes:season>`
                  : null,
                pid === "apple_podcasts" && episodeCheck.value != null
                  ? `    <itunes:episode>${episodeCheck.value}</itunes:episode>`
                  : null,
                "  </item>",
              ]
                .filter(Boolean)
                .join("\n");
              const exportRelPath = exported?.feed_path ?? `exports/podcast/${pid}/feed.xml`;
              const dashUrl =
                pid === "apple_podcasts"
                  ? APPLE_PODCASTS_CONNECT_URL
                  : SPOTIFY_CREATORS_DASH_URL;
              const submitUrl =
                pid === "apple_podcasts"
                  ? APPLE_PODCASTS_CONNECT_URL
                  : SPOTIFY_CREATORS_SUBMIT_URL;
              const copyExact = async (value: string, label: string) => {
                if (!navigator.clipboard?.writeText) {
                  patchPlatform(slot.slotId, pid, {
                    podcastCopyNotice: `Clipboard unavailable. Select and copy the ${label.toLowerCase()} manually.`,
                  });
                  return;
                }
                try {
                  await navigator.clipboard.writeText(value);
                  patchPlatform(slot.slotId, pid, { podcastCopyNotice: `${label} copied` });
                } catch {
                  patchPlatform(slot.slotId, pid, {
                    podcastCopyNotice: `Failed to copy ${label.toLowerCase()}. Select and copy it manually.`,
                  });
                }
              };
              return (
                <div
                  className="od-stack"
                  style={{ "--od-gap": "6px", fontSize: 12 } as CSSProperties}
                  data-testid={`publish-podcast-rss-${pid}`}
                >
                  {pid === "apple_podcasts" ? (
                    <div className="od-row" style={{ gap: 8, flexWrap: "wrap" }}>
                      <div className="od-stack" style={{ "--od-gap": "2px", flex: "1 1 110px" } as CSSProperties}>
                        <label htmlFor={`publish-apple-season-${slot.slotId}`}>
                          Season (optional)
                        </label>
                        <input
                          id={`publish-apple-season-${slot.slotId}`}
                          data-testid="publish-apple-season"
                          type="number"
                          min={1}
                          step={1}
                          inputMode="numeric"
                          value={rt.podcastSeason}
                          disabled={rt.publishing}
                          placeholder="1"
                          onChange={(e) =>
                            patchPlatform(slot.slotId, pid, { podcastSeason: e.target.value })
                          }
                          style={{
                            width: "100%",
                            padding: "6px 8px",
                            fontSize: 12,
                            borderRadius: 6,
                            border: "1px solid var(--rule-soft)",
                            background: "var(--ground-subtle)",
                            color: "var(--ink-ui)",
                          }}
                        />
                        {seasonCheck.error ? (
                          <div
                            data-testid="publish-apple-season-error"
                            style={{ fontSize: 11.5, color: "var(--danger, #c62828)" }}
                          >
                            {seasonCheck.error}
                          </div>
                        ) : null}
                      </div>
                      <div className="od-stack" style={{ "--od-gap": "2px", flex: "1 1 110px" } as CSSProperties}>
                        <label htmlFor={`publish-apple-episode-${slot.slotId}`}>
                          Episode (optional)
                        </label>
                        <input
                          id={`publish-apple-episode-${slot.slotId}`}
                          data-testid="publish-apple-episode"
                          type="number"
                          min={1}
                          step={1}
                          inputMode="numeric"
                          value={rt.podcastEpisode}
                          disabled={rt.publishing}
                          placeholder="1"
                          onChange={(e) =>
                            patchPlatform(slot.slotId, pid, { podcastEpisode: e.target.value })
                          }
                          style={{
                            width: "100%",
                            padding: "6px 8px",
                            fontSize: 12,
                            borderRadius: 6,
                            border: "1px solid var(--rule-soft)",
                            background: "var(--ground-subtle)",
                            color: "var(--ink-ui)",
                          }}
                        />
                        {episodeCheck.error ? (
                          <div
                            data-testid="publish-apple-episode-error"
                            style={{ fontSize: 11.5, color: "var(--danger, #c62828)" }}
                          >
                            {episodeCheck.error}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                  <div style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>
                    {exported ? (
                      <>
                        Podcast RSS 2.0 Exported: merged feed written to{" "}
                        <code data-testid={`publish-podcast-export-path-${pid}`}>{exportRelPath}</code>.
                      </>
                    ) : (
                      <>
                        Preview (incomplete — export to generate ready-to-publish item XML with
                        guid, pubDate, enclosure length, and MIME type). Export path:{" "}
                        <code data-testid={`publish-podcast-export-path-${pid}`}>{exportRelPath}</code>.
                      </>
                    )}
                  </div>
                  <pre
                    data-testid={`publish-podcast-xml-preview-${pid}`}
                    style={{
                      margin: 0,
                      padding: "6px 8px",
                      fontSize: 11,
                      lineHeight: 1.4,
                      borderRadius: 6,
                      border: "1px solid var(--rule-soft)",
                      background: "var(--ground-subtle)",
                      overflowX: "auto",
                      maxHeight: 160,
                    }}
                  >
                    {exported ? exported.item_xml : itemXmlPreview}
                  </pre>
                  {exported?.warnings && exported.warnings.length > 0 ? (
                    <div
                      className="od-stack"
                      data-testid={`publish-podcast-warnings-${pid}`}
                      style={{ "--od-gap": "2px", fontSize: 11.5, color: "var(--amber, #9a6700)" } as CSSProperties}
                    >
                      {exported.warnings.map((w, idx) => (
                        <div key={idx}>Warning: {w}</div>
                      ))}
                    </div>
                  ) : null}
                  {exported?.ai_audio_reminder ? (
                    <div
                      data-testid={`publish-podcast-ai-reminder-${pid}`}
                      style={{ fontSize: 11.5, color: "var(--amber, #9a6700)" }}
                    >
                      {exported.ai_audio_reminder}
                    </div>
                  ) : null}
                  <div className="od-row" style={{ gap: 6, flexWrap: "wrap" }}>
                    {exported ? (
                      <>
                        <button
                          type="button"
                          className="pill-btn pill-light pill-sm"
                          data-testid={`publish-podcast-copy-xml-${pid}`}
                          onClick={() => void copyExact(exported.item_xml, "Episode XML")}
                        >
                          Copy item XML
                        </button>
                        <button
                          type="button"
                          className="pill-btn pill-light pill-sm"
                          data-testid={`publish-podcast-copy-notes-${pid}`}
                          onClick={() => void copyExact(exported.show_notes, "Show notes")}
                        >
                          Copy show notes
                        </button>
                      </>
                    ) : (
                      <span
                        data-testid={`publish-podcast-preview-label-${pid}`}
                        style={{ fontSize: 11, color: "var(--ink-muted)" }}
                      >
                        Export first to copy exact ready-to-publish item XML and show notes.
                      </span>
                    )}
                    <button
                      type="button"
                      className="pill-btn pill-light pill-sm"
                      data-testid={`publish-podcast-open-dashboard-${pid}`}
                      onClick={() => void openExternalUrl(dashUrl).catch(() => {})}
                    >
                      {pid === "apple_podcasts"
                        ? "Open Apple Podcasts Connect"
                        : "Open Spotify for Creators"}
                    </button>
                    {pid === "spotify" ? (
                      <button
                        type="button"
                        className="pill-btn pill-light pill-sm"
                        data-testid="publish-podcast-open-submit-spotify"
                        onClick={() => void openExternalUrl(submitUrl).catch(() => {})}
                      >
                        Submit RSS feed
                      </button>
                    ) : null}
                  </div>
                  {rt.podcastCopyNotice ? (
                    <div
                      data-testid={`publish-podcast-copy-notice-${pid}`}
                      style={{ fontSize: 11, color: "var(--ink-muted)" }}
                    >
                      {rt.podcastCopyNotice}
                    </div>
                  ) : null}
                </div>
              );
            })() : null}
            {pid === "youtube" ? (
              <div className="od-stack" style={{ "--od-gap": "6px", fontSize: 12 } as CSSProperties} data-testid="publish-youtube-fields">
                <label htmlFor={`publish-yt-title-${slot.slotId}`}>YouTube Title (max 100 chars)</label>
                <input
                  id={`publish-yt-title-${slot.slotId}`}
                  data-testid="publish-youtube-title"
                  type="text"
                  value={rt.titleText}
                  maxLength={100}
                  disabled={rt.publishing}
                  onChange={(e) => patchPlatform(slot.slotId, pid, { titleText: e.target.value })}
                  style={{ width: "100%", padding: "6px 8px", fontSize: 12, borderRadius: 6, border: "1px solid var(--rule-soft)", background: "var(--ground-subtle)", color: "var(--ink-ui)" }}
                />
                <label htmlFor={`publish-yt-tags-${slot.slotId}`}>Tags (comma-separated, total max 500 chars)</label>
                <input
                  id={`publish-yt-tags-${slot.slotId}`}
                  data-testid="publish-youtube-tags"
                  type="text"
                  value={rt.tagsText}
                  disabled={rt.publishing}
                  placeholder="tutorial, demo, release"
                  onChange={(e) => patchPlatform(slot.slotId, pid, { tagsText: e.target.value })}
                  style={{ width: "100%", padding: "6px 8px", fontSize: 12, borderRadius: 6, border: "1px solid var(--rule-soft)", background: "var(--ground-subtle)", color: "var(--ink-ui)" }}
                />
                <label htmlFor={`publish-yt-privacy-${slot.slotId}`}>Privacy Status</label>
                <DarkSelect
                  id={`publish-yt-privacy-${slot.slotId}`}
                  data-testid="publish-youtube-privacy"
                  value={rt.privacyStatus}
                  onChange={(e) => patchPlatform(slot.slotId, pid, { privacyStatus: e.target.value })}
                  options={[
                    { value: "private", label: "Private" },
                    { value: "unlisted", label: "Unlisted" },
                    { value: "public", label: "Public" },
                  ]}
                />
              </div>
            ) : null}
            {pid === "tiktok" ? (
              <div className="od-stack" style={{ "--od-gap": "6px", fontSize: 12 } as CSSProperties} data-testid="publish-tiktok-fields">
                <div className="od-row" style={{ gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                  <span data-testid="publish-tiktok-creator">
                    Creator: <strong>{rt.tiktokCreatorInfo?.creator_nickname ?? "TikTok account"}</strong>
                  </span>
                  {(rt.tiktokCreatorInfo?.is_unaudited ?? true) ? (
                    <span className="badge-pill badge-soon" data-testid="publish-tiktok-sandbox-badge">
                      Sandbox / Private Only (unaudited)
                    </span>
                  ) : null}
                </div>
                <label htmlFor={`publish-tt-privacy-${slot.slotId}`}>Privacy Level (required — no default)</label>
                <DarkSelect
                  id={`publish-tt-privacy-${slot.slotId}`}
                  data-testid="publish-tiktok-privacy"
                  value={rt.privacyStatus}
                  disabled={rt.publishing}
                  onChange={(e) => patchPlatform(slot.slotId, pid, { privacyStatus: e.target.value })}
                  options={[
                    { value: "", label: "Select privacy level..." },
                    ...(rt.tiktokCreatorInfo?.privacy_level_options?.length
                      ? rt.tiktokCreatorInfo.privacy_level_options
                      : ["SELF_ONLY"]
                    ).map((opt) => ({ value: opt, label: opt })),
                  ]}
                />
                <div className="od-row" style={{ gap: 12, flexWrap: "wrap", fontSize: 11.5 }}>
                  <label className="od-row" style={{ gap: 4, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={!rt.disableComment}
                      disabled={rt.publishing || Boolean(rt.tiktokCreatorInfo?.comment_disabled)}
                      onChange={(e) => patchPlatform(slot.slotId, pid, { disableComment: !e.target.checked })}
                    />
                    <span>Allow comments</span>
                  </label>
                  <label className="od-row" style={{ gap: 4, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={!rt.disableDuet}
                      disabled={rt.publishing || Boolean(rt.tiktokCreatorInfo?.duet_disabled)}
                      onChange={(e) => patchPlatform(slot.slotId, pid, { disableDuet: !e.target.checked })}
                    />
                    <span>Allow duet</span>
                  </label>
                  <label className="od-row" style={{ gap: 4, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={!rt.disableStitch}
                      disabled={rt.publishing || Boolean(rt.tiktokCreatorInfo?.stitch_disabled)}
                      onChange={(e) => patchPlatform(slot.slotId, pid, { disableStitch: !e.target.checked })}
                    />
                    <span>Allow stitch</span>
                  </label>
                </div>
              </div>
            ) : null}
            {pid === "soundcloud" ? (
              <div className="od-stack" style={{ "--od-gap": "6px", fontSize: 12 } as CSSProperties} data-testid="publish-soundcloud-fields">
                <label htmlFor={`publish-sc-title-${slot.slotId}`}>Track Title (max 255 chars)</label>
                <input
                  id={`publish-sc-title-${slot.slotId}`}
                  data-testid="publish-soundcloud-title"
                  type="text"
                  value={rt.titleText}
                  maxLength={255}
                  disabled={rt.publishing}
                  onChange={(e) => patchPlatform(slot.slotId, pid, { titleText: e.target.value })}
                  style={{ width: "100%", padding: "6px 8px", fontSize: 12, borderRadius: 6, border: "1px solid var(--rule-soft)", background: "var(--ground-subtle)", color: "var(--ink-ui)" }}
                />
                <label htmlFor={`publish-sc-genre-${slot.slotId}`}>Genre (optional)</label>
                <input
                  id={`publish-sc-genre-${slot.slotId}`}
                  data-testid="publish-soundcloud-genre"
                  type="text"
                  value={rt.genre}
                  disabled={rt.publishing}
                  placeholder="Electronic, Ambient, Podcast..."
                  onChange={(e) => patchPlatform(slot.slotId, pid, { genre: e.target.value })}
                  style={{ width: "100%", padding: "6px 8px", fontSize: 12, borderRadius: 6, border: "1px solid var(--rule-soft)", background: "var(--ground-subtle)", color: "var(--ink-ui)" }}
                />
                <label htmlFor={`publish-sc-tags-${slot.slotId}`}>Tags (comma-separated)</label>
                <input
                  id={`publish-sc-tags-${slot.slotId}`}
                  data-testid="publish-soundcloud-tags"
                  type="text"
                  value={rt.tagsText}
                  disabled={rt.publishing}
                  placeholder="synthwave, demo"
                  onChange={(e) => patchPlatform(slot.slotId, pid, { tagsText: e.target.value })}
                  style={{ width: "100%", padding: "6px 8px", fontSize: 12, borderRadius: 6, border: "1px solid var(--rule-soft)", background: "var(--ground-subtle)", color: "var(--ink-ui)" }}
                />
                <label htmlFor={`publish-sc-sharing-${slot.slotId}`}>Sharing</label>
                <DarkSelect
                  id={`publish-sc-sharing-${slot.slotId}`}
                  data-testid="publish-soundcloud-sharing"
                  value={rt.privacyStatus}
                  onChange={(e) => patchPlatform(slot.slotId, pid, { privacyStatus: e.target.value })}
                  options={[
                    { value: "public", label: "Public" },
                    { value: "private", label: "Private" },
                  ]}
                />
              </div>
            ) : null}
            {desc?.capabilities.requires_public_media_url || pid === "threads" || pid === "instagram" ? (
              <div className="od-stack" style={{ "--od-gap": "4px", fontSize: 12 } as CSSProperties}>
                {pid === "threads" ? (
                  <>
                    <label
                      className="od-row"
                      data-testid="publish-threads-carousel-toggle-label"
                      style={{ gap: 6, fontSize: 12, cursor: "pointer" }}
                    >
                      <input
                        type="checkbox"
                        checked={rt.carouselMode}
                        disabled={rt.publishing}
                        data-testid="publish-threads-carousel-toggle"
                        onChange={(e) =>
                          patchPlatform(slot.slotId, pid, { carouselMode: e.target.checked })
                        }
                      />
                      <span>Post as carousel (2–20 public HTTPS URLs)</span>
                    </label>
                    <label htmlFor={`publish-media-url-${slot.slotId}-${pid}`}>
                      Public Media URL(s) (optional, HTTPS only — one per line for carousel)
                    </label>
                    <textarea
                      id={`publish-media-url-${slot.slotId}-${pid}`}
                      data-testid={`publish-media-url-${pid}`}
                      rows={rt.carouselMode ? 4 : 2}
                      value={rt.mediaUrl}
                      disabled={rt.publishing}
                      placeholder="Paste a public HTTPS image or video URL (one per line for a carousel, 2–20 items)"
                      onChange={(e) =>
                        patchPlatform(slot.slotId, pid, { mediaUrl: e.target.value })
                      }
                      style={{
                        width: "100%",
                        padding: "6px 8px",
                        fontSize: 12,
                        borderRadius: 6,
                        border: "1px solid var(--rule-soft)",
                        background: "var(--ground-subtle)",
                        color: "var(--ink-ui)",
                        resize: "vertical",
                      }}
                    />
                    {(() => {
                      const th = getThreadsMediaPayload(rt);
                      return th.validationError ? (
                        <div
                          data-testid="publish-threads-carousel-error"
                          style={{ fontSize: 11.5, color: "var(--danger, #c62828)" }}
                        >
                          {th.validationError}
                        </div>
                      ) : null;
                    })()}
                    {!rt.mediaUrl.trim() &&
                    (slotRt.mediaArtifacts ?? effectiveMediaArtifacts).some(
                      (a) => a.form === "image" || a.form === "video",
                    ) ? (
                      <div
                        data-testid="publish-threads-local-media-notice"
                        style={{ fontSize: 11.5, color: "var(--amber, #9a6700)" }}
                      >
                        Threads requires public HTTPS URLs for images and videos. Local files cannot be uploaded directly — paste one URL per line for a carousel (2–20 items).
                      </div>
                    ) : null}
                  </>
                ) : (
                  <>
                    <label htmlFor={`publish-media-url-${slot.slotId}-${pid}`}>
                      Public Media URL (optional, HTTPS only)
                    </label>
                    <input
                      id={`publish-media-url-${slot.slotId}-${pid}`}
                      data-testid={`publish-media-url-${pid}`}
                      type="url"
                      value={rt.mediaUrl}
                      disabled={rt.publishing}
                      placeholder={
                        pid === "spotify" ||
                        pid === "apple_podcasts" ||
                        pid === "soundcloud" ||
                        (desc?.capabilities.accepted_media_kinds?.length === 1 &&
                          desc.capabilities.accepted_media_kinds[0] === "audio")
                          ? "Public HTTPS audio URL"
                          : "Paste a public HTTPS image or video URL"
                      }
                      onChange={(e) =>
                        patchPlatform(slot.slotId, pid, { mediaUrl: e.target.value })
                      }
                      style={{
                        width: "100%",
                        padding: "6px 8px",
                        fontSize: 12,
                        borderRadius: 6,
                        border: "1px solid var(--rule-soft)",
                        background: "var(--ground-subtle)",
                        color: "var(--ink-ui)",
                      }}
                    />
                    {pid === "instagram" &&
                    !rt.mediaUrl.trim() &&
                    (slotRt.mediaArtifacts ?? effectiveMediaArtifacts).some((a) => a.form === "image") &&
                    !(slotRt.mediaArtifacts ?? effectiveMediaArtifacts).some((a) => a.form === "video") ? (
                      <div
                        data-testid="publish-instagram-local-image-notice"
                        style={{ fontSize: 11.5, color: "var(--amber, #9a6700)" }}
                      >
                        Instagram images must be hosted at a public HTTPS URL. Paste one in Public Media URL.
                      </div>
                    ) : null}
                  </>
                )}
              </div>
            ) : null}
            {desc?.capabilities.supports_draft_mode ? (
              <div className="od-row" style={{ gap: 8, alignItems: "center", fontSize: 12 }}>
                <span>Mode:</span>
                <label className="od-row" style={{ gap: 4, cursor: "pointer" }}>
                  <input
                    type="radio"
                    name={`publish-mode-${slot.slotId}-${pid}`}
                    checked={rt.publishMode === "publish"}
                    onChange={() => patchPlatform(slot.slotId, pid, { publishMode: "publish" })}
                  />
                  <span>Publish immediately</span>
                </label>
                <label className="od-row" style={{ gap: 4, cursor: "pointer" }}>
                  <input
                    type="radio"
                    name={`publish-mode-${slot.slotId}-${pid}`}
                    checked={rt.publishMode === "draft"}
                    onChange={() => patchPlatform(slot.slotId, pid, { publishMode: "draft" })}
                  />
                  <span>Save as draft</span>
                </label>
              </div>
            ) : null}
            {desc?.capabilities.supports_target_selector && connTargets.length > 0 ? (
              <div className="od-row" style={{ gap: 6, fontSize: 12, alignItems: "center" }}>
                <span>{desc.capabilities.target_label ?? "Target"}:</span>
                <DarkSelect
                  value={rt.targetId}
                  onChange={(e) => patchPlatform(slot.slotId, pid, { targetId: e.target.value })}
                  options={connTargets.map((t) => ({ value: t.id, label: t.label }))}
                />
              </div>
            ) : null}
            {pf.links.length > 0 ? (
              <div style={{ fontSize: 11, color: "var(--ink-subtle)" }}>
                Links: {pf.links.map((l) => l.uri).join(", ")}
              </div>
            ) : null}
            {pf.checks.map((check) => (
              <div
                key={check.id}
                data-testid={multiLive ? `preflight-check-${pid}-${check.id}` : `preflight-check-${check.id}`}
                style={{
                  fontSize: 12,
                  color: check.ok
                    ? check.level === "warn"
                      ? "var(--amber, #9a6700)"
                      : "var(--ink-muted)"
                    : "var(--danger, #c62828)",
                }}
              >
                {check.ok ? (check.level === "warn" ? "Warning: " : "OK: ") : "Blocked: "}
                {check.message}
              </div>
            ))}
          </div>
        ) : null}

        {dupInfo && !rt.result ? (
          <div className="od-stack" style={{ "--od-gap": "6px" } as CSSProperties} data-testid="publish-duplicate-box">
            <div style={{ fontSize: 12, color: "var(--ink-ui)" }}>
              Previously published:{" "}
              {dupHref ? (
                <a href={dupHref} target="_blank" rel="noreferrer" data-testid="publish-duplicate-link">
                  {dupHref}
                </a>
              ) : (
                <span>{dupInfo.uri || dupInfo.published_at}</span>
              )}
            </div>
            <label className="od-row" style={{ gap: 6, fontSize: 12, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={rt.allowDuplicate}
                disabled={rt.publishing}
                data-testid={`publish-allow-duplicate-${slot.slotId}`}
                onChange={(e) => patchPlatform(slot.slotId, pid, { allowDuplicate: e.target.checked })}
              />
              <span>Publish again anyway</span>
            </label>
          </div>
        ) : null}

        {rt.result ? (
          <div
            className="od-stack"
            data-testid={multiLive ? `publish-success-${slot.slotId}-${pid}` : `publish-success-${slot.slotId}`}
            style={{ "--od-gap": "4px", fontSize: 12.5, color: "var(--ink-ui)" } as CSSProperties}
          >
            <div className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}>
              <span
                className={
                  rt.result.status === "exported_to_studio"
                    ? "badge-pill badge-sky"
                    : "badge-pill badge-active"
                }
              >
                {rt.result.status === "exported_to_studio" ? "Exported to Studio" : "Published"}
              </span>
              {rt.result.handle ? <span>@{rt.result.handle}</span> : null}
            </div>
            {rt.result.status === "exported_to_studio" ? (
              <div className="od-stack" style={{ "--od-gap": "6px", fontSize: 12 } as CSSProperties}>
                <span>Formatted content copied to clipboard. Paste it into Creator Studio to finish publishing.</span>
                {rt.result.media_paths && rt.result.media_paths.length > 0 ? (
                  <div className="od-stack" style={{ "--od-gap": "4px" } as CSSProperties}>
                    {rt.result.media_paths.map((mp) => (
                      <div key={mp} className="od-row" style={{ gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                        <code style={{ fontSize: 11, wordBreak: "break-all" }}>{mp}</code>
                        <button
                          type="button"
                          className="pill-btn pill-light pill-sm"
                          data-testid={`copy-media-path-${pid}`}
                          onClick={() => void navigator.clipboard?.writeText(mp).catch(() => {})}
                        >
                          Copy Path
                        </button>
                      </div>
                    ))}
                  </div>
                ) : null}
                {rt.result.manual_import_url ? (
                  <button
                    type="button"
                    className="pill-btn pill-light pill-sm"
                    style={{ alignSelf: "flex-start" }}
                    onClick={() => void openExternalUrl(rt.result!.manual_import_url!).catch(() => {})}
                  >
                    Open Creator Studio
                  </button>
                ) : null}
              </div>
            ) : pubHref ? (
              <a href={pubHref} target="_blank" rel="noreferrer" data-testid="publish-post-link">
                {pubHref}
              </a>
            ) : (
              <span data-testid="publish-post-uri">
                {rt.result.uri || `Record ${rt.result.record_id}`}
              </span>
            )}
          </div>
        ) : null}

        {rt.error ? (
          <div
            className="od-stack"
            data-testid={multiLive ? `publish-error-${slot.slotId}-${pid}` : `publish-error-${slot.slotId}`}
            style={{ "--od-gap": "6px", fontSize: 12, color: "var(--danger, #c62828)" } as CSSProperties}
          >
            <div>{rt.error.message}</div>
            {isUnknownOutcome ? (
              <div
                className="od-cluster"
                style={{ "--od-gap": "6px", flexWrap: "wrap" } as CSSProperties}
                data-testid={isX ? "publish-x-unknown-actions" : `publish-${pid}-unknown-actions`}
              >
                <button
                  type="button"
                  className="pill-btn pill-light pill-sm"
                  disabled={rt.resolving || rt.publishing || !rt.error.recordId}
                  data-testid={isX ? "publish-x-mark-published-btn" : `publish-${pid}-mark-published-btn`}
                  onClick={() => void resolveXUnknownAsPublished(slot, pid)}
                >
                  {rt.resolving ? "Updating..." : `Check ${platName} & Mark as Published`}
                </button>
                <button
                  type="button"
                  className="pill-btn pill-outline pill-sm"
                  disabled={rt.resolving || rt.publishing}
                  data-testid={isX ? "publish-x-retry-btn" : `publish-${pid}-retry-btn`}
                  onClick={() => void publishOnePlatform(slot, pid, { resolveUnknown: "retry" })}
                >
                  {rt.publishing ? "Retrying..." : "Retry Publishing"}
                </button>
              </div>
            ) : isBatch && canPlatformPublish(slot, slotRt, pid) ? (
              <button
                type="button"
                className="pill-btn pill-outline pill-sm"
                style={{ alignSelf: "flex-start" }}
                disabled={rt.publishing}
                data-testid={`publish-retry-${slot.slotId}`}
                onClick={() => void publishOnePlatform(slot, pid)}
              >
                Retry slot
              </button>
            ) : null}
          </div>
        ) : null}

        {showConnectBtn && !rt.result ? (
          <button
            type="button"
            className="pill-btn pill-outline pill-sm"
            style={{ alignSelf: "flex-start" }}
            data-testid={
              isX
                ? "publish-connect-x-btn"
                : pid === "bluesky"
                  ? "publish-connect-bluesky-btn"
                  : `publish-connect-${pid}-btn`
            }
            onClick={openPersonaSettings}
          >
            {isExpired ? `Reconnect ${platName} in Persona` : `Connect ${platName} in Persona`}
          </button>
        ) : null}
      </div>
    );
  };

  const renderSlotBody = (slot: PublishSlotItem) => {
    const slotRt = runtimeMap[slot.slotId];
    if (!slotRt) return null;
    const livePlats = getLivePlatforms(slot.platforms);
    const unsupportedPlatforms = slot.platforms.filter((p) => !isPlatformLiveConnectable(p));
    const multiLive = livePlats.length > 1;

    return (
      <div
        key={slot.slotId}
        className="card-subtle od-stack"
        data-testid={isBatch ? `publish-slot-${slot.slotId}` : "publish-confirm-body"}
        style={{ "--od-gap": "8px" } as CSSProperties}
      >
        <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
          <div className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}>
            {isBatch ? (
              <input
                type="checkbox"
                checked={slotRt.selected}
                disabled={anyPublishing || livePlats.every((pid) => Boolean(slotRt.platforms[pid]?.result))}
                data-testid={`publish-slot-check-${slot.slotId}`}
                onChange={(e) => patchSlotSelected(slot.slotId, e.target.checked)}
              />
            ) : null}
            <strong style={{ fontSize: 13 }}>
              {slot.title || "Untitled post"}
              {slot.date ? ` · ${slot.date}${slot.time ? ` ${slot.time}` : ""}` : ""}
            </strong>
          </div>
          <div className="od-cluster" style={{ "--od-gap": "4px" } as CSSProperties}>
            {slot.platforms.map((pid) => (
              <span
                key={pid}
                className={`badge-pill ${isPlatformLiveConnectable(pid) ? "badge-sky" : "badge-neutral"}`}
                style={{ fontSize: 10.5 }}
              >
                <PlatformMark id={pid} size={10} /> {PLATFORM_NAME[pid] ?? pid}
              </span>
            ))}
          </div>
        </div>

        {unsupportedPlatforms.length > 0 ? (
          <div
            data-testid={`publish-unsupported-${slot.slotId}`}
            style={{ fontSize: 11.5, color: "var(--ink-muted)" }}
          >
            {unsupportedPlatforms.map((p) => PLATFORM_NAME[p] ?? p).join(", ")}: Live publishing not yet supported — not sent.
          </div>
        ) : null}

        {livePlats.map((pid) => renderPlatformSection(slot, slotRt, pid, multiLive))}
      </div>
    );
  };

  return (
    <Modal id={id} title={title} onClose={onClose}>
      <div className="od-stack" style={{ "--od-gap": "12px" } as CSSProperties}>
        {pureMedia ? (
          <div className="badge-pill badge-amber" data-testid="publish-pure-media-notice">
            Pure media runs have no post text; prompts will not be sent to the platform. You can inspect and keep the artifacts below.
          </div>
        ) : null}
        {effectiveMediaArtifacts.length > 0 ? (
          <div className="od-stack" data-testid="publish-media-artifacts" style={{ "--od-gap": "8px" } as CSSProperties}>
            <div style={{ fontSize: 12, fontWeight: 600 }}>Generated media files ({effectiveMediaArtifacts.length})</div>
            <label
              className="od-row"
              style={{ gap: 6, fontSize: 12, cursor: "pointer" }}
              data-testid="publish-ai-media-toggle-label"
            >
              <input
                type="checkbox"
                checked={containsRealisticAiMedia}
                data-testid="publish-ai-media-toggle"
                onChange={(e) => setContainsRealisticAiMedia(e.target.checked)}
              />
              <span>Contains realistic AI image/video/audio?</span>
            </label>
            {effectiveMediaArtifacts.map((art) => {
              const url = resolveArtifactUrl(art);
              return (
                <div key={art.artifact_id} className="od-stack" style={{ "--od-gap": "4px" } as CSSProperties} data-testid={`publish-media-item-${art.artifact_id}`}>
                  <div className="od-cluster" style={{ "--od-gap": "6px", fontSize: 12 } as CSSProperties}>
                    <span className="badge-pill badge-sky">{art.form}</span>
                    <span>{art.mime}</span>
                    <span>{formatBytes(art.bytes)}</span>
                    <span>{art.provider}</span>
                  </div>
                  {url ? (
                    art.form === "image" ? (
                      <img src={url} alt={art.artifact_id} style={{ maxWidth: "240px", borderRadius: "6px" }} />
                    ) : art.form === "video" ? (
                      <video src={url} controls style={{ maxWidth: "280px", borderRadius: "6px" }} />
                    ) : (
                      <audio src={url} controls />
                    )
                  ) : (
                    <span style={{ fontSize: 11, color: "var(--ink-muted)" }}>Artifact file missing</span>
                  )}
                </div>
              );
            })}
          </div>
        ) : null}
        {!pureMedia && allTargets.length > 1 ? (
          <div
            data-testid="publish-summary-bar"
            style={{ fontSize: 11.5, color: "var(--ink-muted)" }}
          >
            {readyCount} ready ·{" "}
            {allTargets.filter(({ slot, pid }) => {
              const rt = runtimeMap[slot.slotId]?.platforms[pid];
              return Boolean(rt?.preflightError || (rt?.preflight && isBlockingWithoutDuplicate(rt.preflight)));
            }).length}{" "}
            blocked ·{" "}
            {allTargets.filter(({ slot, pid }) => Boolean(runtimeMap[slot.slotId]?.platforms[pid]?.result)).length}{" "}
            published
          </div>
        ) : null}
        {!pureMedia ? normalizedSlots.map(renderSlotBody) : null}

        <div className="od-cluster" style={{ "--od-gap": "8px", justifyContent: "flex-end" } as CSSProperties}>
          {allSucceeded ? (
            <button
              type="button"
              className="pill-btn pill-dark pill-sm"
              data-testid="publishConfirmDone"
              onClick={onClose}
            >
              Done
            </button>
          ) : (
            <>
              <button
                type="button"
                className="pill-btn pill-outline pill-sm"
                data-testid="publishConfirmCancel"
                onClick={onClose}
              >
                Cancel
              </button>
              <button
                type="button"
                className="pill-btn pill-dark pill-sm"
                disabled={pureMedia || anyPublishing || anyLoading || readyCount === 0}
                data-testid="publishConfirmSubmit"
                onClick={() => void publishReadySlots()}
              >
                <UiIcon name="bolt" size={12} />{" "}
                {anyPublishing
                  ? "Publishing..."
                  : isBatch
                    ? `Confirm & Publish (${readyCount})`
                    : hasSingleRetryableError
                      ? "Retry Publish"
                      : "Confirm & Publish"}
              </button>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
