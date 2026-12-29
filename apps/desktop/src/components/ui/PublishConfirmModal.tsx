/**
 * PublishConfirmModal.tsx — Shared confirmation modal for live publishing.
 *
 * Reused by Studio, Campaigns, Home, Calendar, and CalendarDialog.
 * - Generates a fresh idempotency_key when opened (reused on manual retries
 *   within the same modal session).
 * - Runs publish.preflight before enabling Confirm.
 * - Never skips confirmation (even if Auto-approve is toggled elsewhere).
 * - Never marks anything published on failure or for unsupported platforms.
 * - Supports both single-post and multi-slot (Campaigns) publish flows.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  BridgeCallError,
  draftRead,
  publishPost,
  publishPreflight,
  type PublishAlreadyPublished,
  type PublishPostResult,
  type PublishPreflightResult,
} from "../../bridge";
import { PLATFORM_NAME, PlatformMark, UiIcon } from "../icons";
import { navigateTo } from "../navigate";
import { formatBytes, resolveArtifactUrl, type DraftArtifactWire } from "../../lib/draftMedia";
import { useWorkbenchDispatchOptional } from "../state/WorkbenchProvider";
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
}

export interface PublishErrorInfo {
  kind?: string;
  message: string;
  recordId?: string;
  idempotencyKey: string;
  code?: number;
  isConflict?: boolean;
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
  /** Single-post mode: true when publishing a Bluesky adapted override copy. */
  usingPlatformOverride?: boolean;
  /** Single-post mode: optional existing idempotency key to reuse for NeedsReconcile. */
  idempotencyKey?: string;
  /** Media artifacts produced in the workflow run (displayed for review, never uploaded as post body). */
  mediaArtifacts?: DraftArtifactWire[];
  /** True when the run contains only media drafts and no text craft draft. */
  pureMedia?: boolean;
  /** Multi-slot mode (Campaigns). When provided, renders per-slot preflight & results. */
  slots?: PublishSlotItem[];
  /** Single-post mode: optional hook invoked right before publish.post; returning false or { ok: false } aborts sending. */
  onBeforePost?: (idempotencyKey: string) => Promise<boolean | { ok: boolean; error?: string }>;
  onClose: () => void;
  onPublished?: (result: PublishPostResult) => void;
  onSlotPublished?: (slotId: string, result: PublishPostResult) => void;
  /** Single-post mode: invoked when publish.post fails (never called for preflight errors). */
  onError?: (info: PublishErrorInfo) => void;
}

type SlotErrorState = {
  kind?: string;
  message: string;
  recordId?: string;
  code?: number;
  isConflict?: boolean;
  alreadyPublished?: PublishAlreadyPublished;
};

type SlotRuntime = {
  idempotencyKey: string;
  selected: boolean;
  loading: boolean;
  publishing: boolean;
  draftText: string;
  draftUpdatedAt?: string;
  preflight: PublishPreflightResult | null;
  preflightError: string | null;
  allowDuplicate: boolean;
  result: PublishPostResult | null;
  error: SlotErrorState | null;
};

function makeIdempotencyKey(prefix = "pub"): string {
  const c = typeof globalThis !== "undefined" ? (globalThis as { crypto?: Crypto }).crypto : undefined;
  if (c && typeof c.randomUUID === "function") {
    return `${prefix}-${c.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function extractErrorState(err: unknown): SlotErrorState {
  if (err instanceof BridgeCallError) {
    const data = err.data && typeof err.data === "object" ? (err.data as Record<string, unknown>) : null;
    const kind = typeof data?.kind === "string" ? data.kind : undefined;
    const recordId = typeof data?.record_id === "string" && data.record_id.trim() ? data.record_id : undefined;
    const rawMsg =
      (err.rawMessage && err.rawMessage.trim()) ||
      (err.message && err.message.trim()) ||
      "Publish failed. Please try again.";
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
    return { kind, message: rawMsg, recordId, code: err.code, isConflict, alreadyPublished };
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

export function PublishConfirmModal({
  id = "publishConfirmModal",
  title = "Confirm & Publish",
  platforms = ["bluesky"],
  draftId,
  postTitle,
  previewText = "",
  usingPlatformOverride = false,
  idempotencyKey,
  mediaArtifacts = [],
  pureMedia = false,
  slots,
  onBeforePost,
  onClose,
  onPublished,
  onSlotPublished,
  onError,
}: PublishConfirmModalProps) {
  const dispatch = useWorkbenchDispatchOptional();
  const isBatch = Array.isArray(slots);

  const normalizedSlots: PublishSlotItem[] = useMemo(() => {
    if (slots) return slots;
    return [
      {
        slotId: "__single__",
        title: postTitle || "Untitled post",
        platforms,
        draftId,
        draftText: previewText,
      },
    ];
  }, [slots, postTitle, platforms, draftId, previewText]);

  const [runtimeMap, setRuntimeMap] = useState<Record<string, SlotRuntime>>(() => {
    const initial: Record<string, SlotRuntime> = {};
    for (const slot of normalizedSlots) {
      initial[slot.slotId] = {
        idempotencyKey: !isBatch && idempotencyKey ? idempotencyKey : makeIdempotencyKey("pub"),
        selected: true,
        loading: Boolean(slot.draftId && slot.platforms.includes("bluesky")),
        publishing: false,
        draftText: slot.draftText ?? "",
        draftUpdatedAt: slot.draftUpdatedAt,
        preflight: null,
        preflightError: null,
        allowDuplicate: false,
        result: null,
        error: null,
      };
    }
    return initial;
  });

  const [batchPublishing, setBatchPublishing] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const patchSlot = useCallback((slotId: string, patch: Partial<SlotRuntime>) => {
    if (!mountedRef.current) return;
    setRuntimeMap((prev) => {
      const cur = prev[slotId];
      if (!cur) return prev;
      return { ...prev, [slotId]: { ...cur, ...patch } };
    });
  }, []);

  const runPreflightForSlot = useCallback(
    async (slot: PublishSlotItem) => {
      const targetsBluesky = slot.platforms.includes("bluesky");
      if (!targetsBluesky) {
        patchSlot(slot.slotId, { loading: false, preflight: null, preflightError: null });
        return;
      }
      if (!slot.draftId) {
        patchSlot(slot.slotId, {
          loading: false,
          preflight: null,
          preflightError: "Bind a saved draft before publishing.",
        });
        return;
      }
      patchSlot(slot.slotId, { loading: true, preflightError: null, error: null });
      try {
        let resolvedText = slot.draftText ?? "";
        let resolvedUpdatedAt = slot.draftUpdatedAt;
        if (!resolvedText || !resolvedUpdatedAt) {
          try {
            const loaded = await draftRead({ draft_id: slot.draftId });
            if (!usingPlatformOverride || isBatch) {
              resolvedText = loaded.text;
            }
            resolvedUpdatedAt = loaded.updated_at;
          } catch {
            // Let publishPreflight report the canonical missing/unreadable draft check.
          }
        }
        const pf = await publishPreflight({
          platform: "bluesky",
          draft_id: slot.draftId,
          text: !isBatch && usingPlatformOverride ? previewText : undefined,
        });
        patchSlot(slot.slotId, {
          loading: false,
          preflight: pf,
          draftText: !isBatch && usingPlatformOverride ? previewText : resolvedText,
          draftUpdatedAt: pf.draft_updated_at ?? resolvedUpdatedAt,
        });
      } catch (err) {
        const parsed = extractErrorState(err);
        patchSlot(slot.slotId, {
          loading: false,
          preflight: null,
          preflightError: parsed.message,
        });
      }
    },
    [isBatch, patchSlot, previewText, usingPlatformOverride],
  );

  // Run preflight once on modal mount.
  const preflightStartedRef = useRef(false);
  useEffect(() => {
    if (preflightStartedRef.current) return;
    preflightStartedRef.current = true;
    for (const slot of normalizedSlots) {
      void runPreflightForSlot(slot);
    }
  }, [normalizedSlots, runPreflightForSlot]);

  const canSlotPublish = (slot: PublishSlotItem, rt: SlotRuntime | undefined): boolean => {
    if (!rt || !rt.selected || rt.loading || rt.publishing || rt.result) return false;
    if (!slot.platforms.includes("bluesky") || !slot.draftId) return false;
    if (rt.preflightError || !rt.preflight) return false;
    if (isBlockingWithoutDuplicate(rt.preflight)) return false;
    if (hasDuplicateCheck(rt.preflight) && !rt.allowDuplicate) return false;
    if (!rt.draftUpdatedAt) return false;
    return true;
  };

  const publishOneSlot = async (slot: PublishSlotItem) => {
    const rt = runtimeMap[slot.slotId];
    if (!rt || !slot.draftId || !rt.draftUpdatedAt || rt.publishing) return;
    if (!isBatch && onBeforePost) {
      patchSlot(slot.slotId, { publishing: true, error: null });
      try {
        const verdict = await onBeforePost(rt.idempotencyKey);
        const allowed = typeof verdict === "boolean" ? verdict : verdict?.ok === true;
        if (!allowed) {
          const msg =
            (typeof verdict === "object" && verdict?.error) ||
            "Could not save publish state before sending. Publish was aborted.";
          patchSlot(slot.slotId, {
            publishing: false,
            error: { message: msg },
          });
          return;
        }
      } catch (err) {
        patchSlot(slot.slotId, {
          publishing: false,
          error: extractErrorState(err),
        });
        return;
      }
    } else {
      patchSlot(slot.slotId, { publishing: true, error: null });
    }
    try {
      const res = await publishPost({
        platform: "bluesky",
        draft_id: slot.draftId,
        text: !isBatch && usingPlatformOverride ? previewText : undefined,
        draft_updated_at: rt.draftUpdatedAt,
        idempotency_key: rt.idempotencyKey,
        allow_duplicate: rt.allowDuplicate || undefined,
      });
      patchSlot(slot.slotId, { publishing: false, result: res, error: null });
      if (isBatch) onSlotPublished?.(slot.slotId, res);
      else onPublished?.(res);
    } catch (err) {
      const parsed = extractErrorState(err);
      patchSlot(slot.slotId, {
        publishing: false,
        error: parsed,
        preflight:
          parsed.alreadyPublished && rt.preflight
            ? { ...rt.preflight, already_published: parsed.alreadyPublished }
            : rt.preflight,
      });
      if (!isBatch) {
        onError?.({
          kind: parsed.kind,
          message: parsed.message,
          recordId: parsed.recordId,
          idempotencyKey: rt.idempotencyKey,
          code: parsed.code,
          isConflict: parsed.isConflict,
        });
      }
    }
  };

  const publishReadySlots = async () => {
    if (batchPublishing) return;
    setBatchPublishing(true);
    try {
      for (const slot of normalizedSlots) {
        const rt = runtimeMap[slot.slotId];
        if (canSlotPublish(slot, rt)) {
          await publishOneSlot(slot);
        }
      }
    } finally {
      if (mountedRef.current) setBatchPublishing(false);
    }
  };

  const openBlueskySettings = () => {
    onClose();
    dispatch?.({ type: "nav/set", nav: "persona" });
    navigateTo("persona");
  };

  const readyCount = normalizedSlots.filter((s) => canSlotPublish(s, runtimeMap[s.slotId])).length;
  const anyPublishing =
    batchPublishing || normalizedSlots.some((s) => runtimeMap[s.slotId]?.publishing);
  const anyLoading = normalizedSlots.some((s) => runtimeMap[s.slotId]?.loading);
  const allSucceeded =
    normalizedSlots.some((s) => s.platforms.includes("bluesky")) &&
    normalizedSlots
      .filter((s) => s.platforms.includes("bluesky") && runtimeMap[s.slotId]?.selected)
      .every((s) => Boolean(runtimeMap[s.slotId]?.result));

  const renderSlotBody = (slot: PublishSlotItem) => {
    const rt = runtimeMap[slot.slotId];
    if (!rt) return null;
    const targetsBluesky = slot.platforms.includes("bluesky");
    const unsupportedPlatforms = slot.platforms.filter((p) => p !== "bluesky");
    const pf = rt.preflight;
    const showConnectBtn =
      pf?.connection === "disconnected" ||
      pf?.connection === "unreachable" ||
      rt.error?.kind === "not_connected" ||
      rt.error?.kind === "unreachable" ||
      rt.error?.kind === "auth_expired";
    const dupInfo = rt.error?.alreadyPublished ?? pf?.already_published;
    const dupHref = dupInfo ? postHref(dupInfo) : null;
    const pubHref = rt.result ? postHref(rt.result) : null;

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
                checked={rt.selected}
                disabled={anyPublishing || Boolean(rt.result)}
                data-testid={`publish-slot-check-${slot.slotId}`}
                onChange={(e) => patchSlot(slot.slotId, { selected: e.target.checked })}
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
                className={`badge-pill ${pid === "bluesky" ? "badge-sky" : "badge-neutral"}`}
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

        {targetsBluesky ? (
          <>
            {!isBatch && usingPlatformOverride ? (
              <div className="badge-pill badge-sky" data-testid="publish-override-notice" style={{ alignSelf: "flex-start" }}>
                Publishing Bluesky adapted copy (draft body is not overwritten)
              </div>
            ) : null}

            {pf?.account?.handle ? (
              <div style={{ fontSize: 12, color: "var(--ink-muted)" }} data-testid={`publish-account-${slot.slotId}`}>
                Bluesky account: <strong>@{pf.account.handle}</strong>
              </div>
            ) : null}

            {slot.draftId ? (
              <div
                data-testid={`publish-preview-${slot.slotId}`}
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
                  <span data-testid="publish-grapheme-count">
                    {pf.graphemes} / {pf.grapheme_limit} graphemes
                  </span>
                  {(pf.bytes > 2000 || pf.bytes > pf.byte_limit || pf.bytes !== pf.graphemes) ? (
                    <span data-testid="publish-byte-count">
                      {pf.bytes} / {pf.byte_limit} bytes
                    </span>
                  ) : null}
                  {pf.links.length > 0 ? (
                    <span data-testid="publish-link-count">{pf.links.length} link(s)</span>
                  ) : null}
                </div>
                {pf.links.length > 0 ? (
                  <div style={{ fontSize: 11, color: "var(--ink-subtle)" }}>
                    Links: {pf.links.map((l) => l.uri).join(", ")}
                  </div>
                ) : null}
                {pf.checks.map((check) => (
                  <div
                    key={check.id}
                    data-testid={`preflight-check-${check.id}`}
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
                    onChange={(e) => patchSlot(slot.slotId, { allowDuplicate: e.target.checked })}
                  />
                  <span>Publish again anyway</span>
                </label>
              </div>
            ) : null}

            {rt.result ? (
              <div
                className="od-stack"
                data-testid={`publish-success-${slot.slotId}`}
                style={{ "--od-gap": "4px", fontSize: 12.5, color: "var(--ink-ui)" } as CSSProperties}
              >
                <div className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}>
                  <span className="badge-pill badge-active">Published</span>
                  {rt.result.handle ? <span>@{rt.result.handle}</span> : null}
                </div>
                {pubHref ? (
                  <a href={pubHref} target="_blank" rel="noreferrer" data-testid="publish-post-link">
                    {pubHref}
                  </a>
                ) : (
                  <span data-testid="publish-post-uri">{rt.result.uri}</span>
                )}
              </div>
            ) : null}

            {rt.error ? (
              <div
                className="od-stack"
                data-testid={`publish-error-${slot.slotId}`}
                style={{ "--od-gap": "6px", fontSize: 12, color: "var(--danger, #c62828)" } as CSSProperties}
              >
                <div>{rt.error.message}</div>
                {isBatch && canSlotPublish(slot, rt) ? (
                  <button
                    type="button"
                    className="pill-btn pill-outline pill-sm"
                    style={{ alignSelf: "flex-start" }}
                    disabled={rt.publishing}
                    data-testid={`publish-retry-${slot.slotId}`}
                    onClick={() => void publishOneSlot(slot)}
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
                data-testid="publish-connect-bluesky-btn"
                onClick={openBlueskySettings}
              >
                Connect Bluesky in Persona
              </button>
            ) : null}
          </>
        ) : null}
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
        {mediaArtifacts.length > 0 ? (
          <div className="od-stack" data-testid="publish-media-artifacts" style={{ "--od-gap": "8px" } as CSSProperties}>
            <div style={{ fontSize: 12, fontWeight: 600 }}>Generated media files ({mediaArtifacts.length})</div>
            {mediaArtifacts.map((art) => {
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
                    : runtimeMap.__single__?.error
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
