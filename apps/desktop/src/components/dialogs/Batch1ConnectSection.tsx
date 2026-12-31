/**
 * Batch1ConnectSection.tsx — Declarative registry-driven Connect UI for all
 * 13 batch-1 social platforms (Mastodon, Nostr, Lemmy, Farcaster, WordPress,
 * Ghost, Dev.to, Hashnode, Medium, Tumblr, Telegram, Discord, Slack).
 *
 * Features:
 * - Auto-opens the official credential/authorization page when the user picks
 *   a platform or switches auth mode, with session-level dedup and a self-hosted
 *   domain gate so we never pop broken or duplicate browser tabs.
 * - Always exposes a "Re-open official page" button and copy fallback on failure.
 * - Optional read-only "Check permissions" probe for Telegram/Discord/Slack.
 * - Optional "Send test draft" guidance for draft-capable platforms.
 * - Never echoes secrets in error messages.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  BridgeCallError,
  ISOLATED_WEB_LOGIN_PLATFORMS,
  X_OAUTH2_CALLBACK_URL,
  openExternalUrl,
  openIsolatedWebLogin,
  socialConnect,
  socialDisconnect,
  socialOAuth2Cancel,
  socialOAuth2Poll,
  socialOAuth2Start,
  socialProbePermissions,
  type PlatformDescriptorWire,
} from "../../bridge";
import { colors, radius, spacing, type as typeTokens } from "../../tokens";
import {
  defaultPlatformState,
  parsePlatformConnectionResponse,
  type PlatformConnectionState,
} from "../state/socialStatus";
import { DialogInput, DialogNote } from "./bits";

const POLL_INTERVAL_MS = 600;

function extractInstanceHost(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const httpsPrefix = ["https:", "//"].join("");
    const u = new URL(trimmed.includes("://") ? trimmed : `${httpsPrefix}${trimmed}`);
    if (u.protocol !== "https:") return null;
    if (u.port && u.port !== "443") return null;
    const h = u.hostname.toLowerCase();
    if (!h || h === "localhost" || !h.includes(".") || h.endsWith(".local") || h.endsWith(".internal")) {
      return null;
    }
    if (/^(127\.|10\.|192\.168\.|169\.254\.)/.test(h)) return null;
    const path = u.pathname.replace(/\/+$/, "");
    return path ? `${h}${path}` : h;
  } catch {
    return null;
  }
}

function buildOfficialUrl(
  officialUrl: string,
  requiresInstanceHost: boolean,
  instanceValue: string,
): string | null {
  if (!requiresInstanceHost) return officialUrl;
  const host = extractInstanceHost(instanceValue);
  if (!host) return null;
  return officialUrl.replace("{instance}", host);
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Ignore clipboard errors.
  }
  return false;
}

export interface Batch1ConnectSectionProps {
  descriptor: PlatformDescriptorWire;
  connection: PlatformConnectionState;
  onConnectionChange: (next: PlatformConnectionState) => void;
  onToast: (text: string) => void;
  onClose: () => void;
  draftMarkdown?: string;
}

export function Batch1ConnectSection({
  descriptor,
  connection,
  onConnectionChange,
  onToast,
  onClose,
  draftMarkdown,
}: Batch1ConnectSectionProps) {
  const authModes = descriptor.auth_modes;
  const initialMode = authModes.find((m) => m.recommended)?.id ?? authModes[0]?.id ?? "";
  const [authModeId, setAuthModeId] = useState(initialMode);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [fallbackUrl, setFallbackUrl] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [probeMessage, setProbeMessage] = useState<string | null>(null);
  const [probeOk, setProbeOk] = useState<boolean | null>(null);
  const [oauthFlowId, setOauthFlowId] = useState<string | null>(null);
  const [oauthStatus, setOauthStatus] = useState<"idle" | "waiting" | "failed">("idle");

  const openedRef = useRef<Set<string>>(new Set());
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flowRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  const activeMode = useMemo(
    () => authModes.find((m) => m.id === authModeId) ?? authModes[0],
    [authModes, authModeId],
  );

  const instanceInput = fields.instance_url ?? fields.site_url ?? "";
  const resolvedOfficialUrl = activeMode
    ? buildOfficialUrl(activeMode.official_url, activeMode.requires_instance_host, instanceInput)
    : null;

  const stopPolling = useCallback(() => {
    if (pollRef.current !== null) {
      clearTimeout(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopPolling();
      if (flowRef.current) {
        const fid = flowRef.current;
        flowRef.current = null;
        void socialOAuth2Cancel({ flow_id: fid }).catch(() => {});
      }
    };
  }, [stopPolling]);

  const safeOpenUrl = useCallback(async (url: string) => {
    setOpenError(null);
    setFallbackUrl(null);
    try {
      await openExternalUrl(url);
    } catch {
      if (!mountedRef.current) return;
      setOpenError("Could not open the browser automatically. Copy the official URL below.");
      setFallbackUrl(url);
    }
  }, []);

  // Auto-open official credential/auth page when selecting platform or switching mode
  // (gated on valid domain for self-hosted platforms; deduped per session).
  useEffect(() => {
    if (!activeMode || connection.status === "connected") return;
    if (activeMode.url_kind === "oauth2_dynamic" && descriptor.id === "mastodon") {
      return;
    }
    if (!resolvedOfficialUrl) return;
    const dedupKey = `${descriptor.id}:${activeMode.id}:${resolvedOfficialUrl}`;
    if (openedRef.current.has(dedupKey)) return;
    openedRef.current.add(dedupKey);
    void safeOpenUrl(resolvedOfficialUrl);
  }, [activeMode, connection.status, descriptor.id, resolvedOfficialUrl, safeOpenUrl]);

  const setField = (key: string, val: string) => {
    setFields((prev) => ({ ...prev, [key]: val }));
    setError(null);
  };

  const handleOAuth2Start = async () => {
    setBusy(true);
    setError(null);
    setOauthStatus("waiting");
    try {
      const payload: Record<string, unknown> = { platform: descriptor.id };
      if (fields.instance_url) payload.instance_url = fields.instance_url.trim();
      if (fields.client_id) payload.client_id = fields.client_id.trim();
      if (fields.app_id) payload.app_id = fields.app_id.trim();
      if (fields.client_key) payload.client_key = fields.client_key.trim();
      if (fields.client_secret) payload.client_secret = fields.client_secret.trim();
      if (fields.redirect_uri) payload.redirect_uri = fields.redirect_uri.trim();
      const res = await socialOAuth2Start(payload);
      if (res.manual_code_exchange || !res.flow_id) {
        setOauthStatus("idle");
        setBusy(false);
        await safeOpenUrl(res.authorize_url);
        onToast("Paste the authorization code returned to your HTTPS redirect URI.");
        return;
      }
      flowRef.current = res.flow_id;
      setOauthFlowId(res.flow_id);
      await safeOpenUrl(res.authorize_url);

      const poll = async () => {
        if (!mountedRef.current || !flowRef.current) return;
        try {
          const st = await socialOAuth2Poll({ flow_id: flowRef.current });
          if (st.status === "connected") {
            flowRef.current = null;
            setOauthFlowId(null);
            setOauthStatus("idle");
            setBusy(false);
            const next = parsePlatformConnectionResponse(descriptor.id, {
              platforms: [st.account],
            });
            onConnectionChange(next);
            onToast(`${descriptor.display_name} connected`);
            return;
          }
          if (st.status === "pending") {
            pollRef.current = setTimeout(() => void poll(), POLL_INTERVAL_MS);
            return;
          }
          flowRef.current = null;
          setOauthFlowId(null);
          setOauthStatus("failed");
          setBusy(false);
          setError(
            typeof st.message === "string"
              ? st.message
              : "Authorization was cancelled or could not be completed.",
          );
        } catch {
          flowRef.current = null;
          setOauthFlowId(null);
          setOauthStatus("failed");
          setBusy(false);
          setError("Could not poll authorization status.");
        }
      };
      pollRef.current = setTimeout(() => void poll(), POLL_INTERVAL_MS);
    } catch (err) {
      setOauthStatus("failed");
      setBusy(false);
      setError(
        err instanceof BridgeCallError
          ? err.message
          : "Could not start browser authorization.",
      );
    }
  };

  const handleEnableStudioExport = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await socialConnect({
        platform: descriptor.id,
        auth_mode: "import_only",
      });
      const next = parsePlatformConnectionResponse(descriptor.id, res);
      onConnectionChange(next);
      onToast(`${descriptor.display_name} Studio Export enabled`);
    } catch (err) {
      setError(err instanceof BridgeCallError ? err.message : "Could not enable Studio Export.");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleConnect = async () => {
    if (!activeMode) return;
    if (activeMode.id === "import_only") {
      await handleEnableStudioExport();
      return;
    }
    const isManualHttpsOAuth =
      activeMode.id === "oauth2" && descriptor.capabilities.requires_https_redirect;
    if (activeMode.id === "oauth2" && !isManualHttpsOAuth) {
      await handleOAuth2Start();
      return;
    }
    if (isManualHttpsOAuth && !(fields.code ?? "").trim()) {
      await handleOAuth2Start();
      return;
    }
    const secrets = activeMode.fields
      .filter((f) => f.secret)
      .map((f) => fields[f.key] ?? "")
      .filter(Boolean);
    for (const f of activeMode.fields) {
      if (f.required && !(fields[f.key] ?? "").trim()) {
        setError(`${f.label} is required.`);
        return;
      }
    }
    setBusy(true);
    setError(null);
    try {
      const params: Record<string, unknown> & { platform: string; auth_mode?: string } = {
        platform: descriptor.id,
        auth_mode: activeMode.id,
      };
      for (const f of activeMode.fields) {
        const v = (fields[f.key] ?? "").trim();
        if (v) params[f.key] = v;
      }
      const res = await socialConnect(params);
      const next = parsePlatformConnectionResponse(descriptor.id, res);
      onConnectionChange(next);
      onToast(`${descriptor.display_name} connected`);
      setFields({});
    } catch (err) {
      const raw = err instanceof BridgeCallError ? err.message : "Connection failed.";
      const redacted = secrets.some((s) => raw.includes(s))
        ? `Could not connect ${descriptor.display_name}. Verify your credentials and try again.`
        : raw;
      setError(redacted);
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    setBusy(true);
    setError(null);
    try {
      await socialDisconnect({ platform: descriptor.id });
      onConnectionChange(defaultPlatformState(descriptor.id));
      onToast(`${descriptor.display_name} disconnected`);
    } catch {
      setError(`Could not disconnect ${descriptor.display_name}.`);
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleProbePermissions = async () => {
    setBusy(true);
    setProbeMessage(null);
    setProbeOk(null);
    try {
      const res = await socialProbePermissions({ platform: descriptor.id });
      setProbeOk(res.ok);
      setProbeMessage(res.summary);
    } catch (err) {
      setProbeOk(false);
      setProbeMessage(err instanceof BridgeCallError ? err.message : "Permission check failed.");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  return (
    <div
      className="od-stack"
      style={{ "--od-gap": "12px" } as CSSProperties}
      data-testid={`connect-batch1-${descriptor.id}`}
    >
      {descriptor.notice ? (
        <DialogNote id={`social-notice-${descriptor.id}`}>{descriptor.notice}</DialogNote>
      ) : null}

      {connection.status === "connected" ? (
        <div className="od-stack" style={{ "--od-gap": "10px" } as CSSProperties}>
          <div
            style={{
              padding: spacing.sm,
              borderRadius: radius.inner,
              border: `1px solid ${colors.ruleSoft}`,
              background: colors.surfaceCard,
              fontSize: typeTokens.label,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontWeight: 600 }}>
                {connection.authMode === "import_only"
                  ? `${descriptor.display_name} — Studio Export`
                  : `Connected to ${descriptor.display_name}`}
              </span>
              {connection.authMode === "import_only" ? (
                <span className="badge-pill badge-sky" data-testid={`badge-studio-export-${descriptor.id}`}>
                  Studio Export
                </span>
              ) : null}
            </div>
            <div style={{ color: colors.textSecondary, marginTop: 2 }}>
              {connection.handle ?? connection.accountId ?? "Active account"}
              {connection.authMode ? ` · ${connection.authMode}` : ""}
            </div>
            {connection.targets.length > 0 ? (
              <div style={{ color: colors.textFaint, marginTop: 4, fontSize: 12 }}>
                {connection.targets.length} target{connection.targets.length === 1 ? "" : "s"} available
              </div>
            ) : null}
          </div>

          {descriptor.capabilities.supports_permission_probe ? (
            <div className="od-stack" style={{ "--od-gap": "6px" } as CSSProperties}>
              <button
                type="button"
                className="pill-btn pill-light pill-sm"
                disabled={busy}
                onClick={() => void handleProbePermissions()}
              >
                Check posting permissions (read-only)
              </button>
              {probeMessage ? (
                <div style={{ fontSize: 12, color: probeOk ? colors.textSecondary : colors.danger }}>
                  {probeMessage}
                </div>
              ) : null}
            </div>
          ) : null}

          {descriptor.capabilities.supports_test_draft ? (
            <DialogNote id={`social-test-draft-${descriptor.id}`}>
              Optional: choose &ldquo;Save as draft&rdquo; inside Publish Confirm to safely test posting without publishing publicly.
            </DialogNote>
          ) : null}

          <div
            className="od-row"
            style={{ justifyContent: "space-between", gap: 8, paddingTop: 2 }}
          >
            <button
              type="button"
              className="pill-btn pill-danger pill-sm"
              data-testid="social-disconnect"
              disabled={busy}
              onClick={() => void handleDisconnect()}
            >
              Disconnect
            </button>
            <button type="button" className="pill-btn pill-dark pill-sm" onClick={onClose}>
              Done
            </button>
          </div>
        </div>
      ) : (
        <>
          {authModes.length > 1 ? (
            <div className="od-row" style={{ gap: 6, flexWrap: "wrap" }}>
              {authModes.map((mode) => (
                <button
                  key={mode.id}
                  type="button"
                  data-testid={`social-authmode-${mode.id}`}
                  className={
                    mode.id === authModeId ? "pill-btn pill-dark pill-sm" : "pill-btn pill-light pill-sm"
                  }
                  onClick={() => {
                    setAuthModeId(mode.id);
                    setError(null);
                  }}
                >
                  {mode.label}
                  {mode.recommended ? " (Recommended)" : ""}
                </button>
              ))}
            </div>
          ) : null}

          {activeMode?.hint ? (
            <div style={{ fontSize: 12, color: colors.textSecondary }}>{activeMode.hint}</div>
          ) : null}
          {activeMode?.warning ? (
            <DialogNote id={`social-warn-${descriptor.id}-${activeMode.id}`}>
              {activeMode.warning}
            </DialogNote>
          ) : null}

          {descriptor.capabilities.requires_client_review_for_public ||
          descriptor.capabilities.requires_media ||
          descriptor.capabilities.requires_https_redirect ||
          descriptor.capabilities.requires_public_media_url ||
          descriptor.id === "tiktok" ||
          descriptor.id === "soundcloud" ||
          descriptor.id === "youtube" ? (
            <div className="od-row" style={{ gap: 6, flexWrap: "wrap" }}>
              {descriptor.id === "tiktok" ? (
                <span className="badge-pill badge-soon" data-testid="badge-tiktok-sandbox">
                  Sandbox / Private Only (unaudited)
                </span>
              ) : null}
              {descriptor.id === "soundcloud" ? (
                <span className="badge-pill badge-soon" data-testid="badge-soundcloud-artist-pro">
                  SoundCloud Artist Pro required to register an API app
                </span>
              ) : null}
              {descriptor.id === "youtube" ? (
                <span className="badge-pill badge-soon" data-testid="badge-youtube-quota">
                  100 uploads/day/project quota
                </span>
              ) : null}
              {descriptor.capabilities.requires_client_review_for_public ? (
                <span className="badge-pill badge-soon">Review required for public posting</span>
              ) : null}
              {descriptor.capabilities.requires_https_redirect ? (
                <span className="badge-pill badge-soon">HTTPS redirect needed</span>
              ) : null}
              {descriptor.capabilities.requires_public_media_url ? (
                <span className="badge-pill badge-soon">Public media URL required</span>
              ) : null}
              {descriptor.capabilities.requires_media ? (
                <span className="badge-pill badge-soon">
                  Media required
                  {descriptor.capabilities.accepted_media_kinds?.length
                    ? ` (${descriptor.capabilities.accepted_media_kinds.join("/")})`
                    : ""}
                </span>
              ) : null}
            </div>
          ) : null}

          {resolvedOfficialUrl ? (
            <div className="od-row" style={{ gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <button
                type="button"
                className="pill-btn pill-light pill-sm"
                data-testid={`social-reopen-official-${descriptor.id}`}
                onClick={() => void safeOpenUrl(resolvedOfficialUrl)}
              >
                Open official setup page
              </button>
              <button
                type="button"
                className="pill-btn pill-light pill-sm"
                onClick={async () => {
                  const ok = await copyText(resolvedOfficialUrl);
                  if (ok) {
                    setCopiedKey("official");
                    onToast("Official page URL copied");
                  }
                }}
              >
                {copiedKey === "official" ? "Copied" : "Copy link"}
              </button>
            </div>
          ) : activeMode?.requires_instance_host ? (
            <div style={{ fontSize: 12, color: colors.textFaint }}>
              Enter your public HTTPS domain below to unlock the direct official setup page link.
            </div>
          ) : null}

          {openError ? (
            <div style={{ fontSize: 12, color: colors.danger }}>
              {openError}
              {fallbackUrl ? (
                <div style={{ marginTop: 4 }}>
                  <code style={{ fontSize: 11, wordBreak: "break-all" }}>{fallbackUrl}</code>
                </div>
              ) : null}
            </div>
          ) : null}

          {descriptor.capabilities.supports_manual_import &&
          activeMode?.id === "import_only" ? (
            <div className="od-stack" style={{ "--od-gap": "8px" } as CSSProperties}>
              <div className="od-row" style={{ gap: 8, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="pill-btn pill-dark pill-sm"
                  data-testid={`social-enable-export-${descriptor.id}`}
                  disabled={busy}
                  onClick={() => void handleEnableStudioExport()}
                >
                  {busy ? "Enabling…" : "Enable Creator Studio Export"}
                </button>
                <button
                  type="button"
                  className="pill-btn pill-light pill-sm"
                  data-testid={`social-open-studio-${descriptor.id}`}
                  onClick={() =>
                    void safeOpenUrl(
                      descriptor.capabilities.manual_import_url ?? activeMode.official_url,
                    )
                  }
                >
                  Open Creator Studio
                </button>
                {ISOLATED_WEB_LOGIN_PLATFORMS.has(descriptor.id) ? (
                  <button
                    type="button"
                    className="pill-btn pill-light pill-sm"
                    data-testid={`social-isolated-login-${descriptor.id}`}
                    onClick={async () => {
                      try {
                        const res = await openIsolatedWebLogin(
                          descriptor.id,
                          undefined,
                          descriptor.capabilities.manual_import_url ?? activeMode.official_url,
                        );
                        onToast(
                          res.notice
                            ? res.notice
                            : res.mode === "tauri_isolated"
                              ? `Opened isolated web login for ${descriptor.display_name}`
                              : `Opened ${descriptor.display_name} Creator Studio in your browser`,
                        );
                      } catch {
                        setError("Could not open isolated web login.");
                      }
                    }}
                  >
                    Open isolated web login
                  </button>
                ) : null}
                <button
                  type="button"
                  className="pill-btn pill-light pill-sm"
                  onClick={async () => {
                    const ok = await copyText(draftMarkdown ?? "");
                    onToast(
                      ok
                        ? `Draft copied for ${descriptor.display_name}`
                        : "Select and copy your draft manually",
                    );
                  }}
                >
                  Copy Draft
                </button>
              </div>
              {ISOLATED_WEB_LOGIN_PLATFORMS.has(descriptor.id) ? (
                <div
                  style={{ fontSize: 11, color: colors.textFaint }}
                  data-testid={`social-isolated-note-${descriptor.id}`}
                >
                  Optional: isolated web login opens an in-app window with its own session storage (never reads system browser cookies). You can also use your browser or official API modes anytime.
                </div>
              ) : null}
            </div>
          ) : (
            <div className="od-stack" style={{ "--od-gap": "10px" } as CSSProperties}>
              {(() => {
                const hasHiddenAdvanced =
                  !showAdvanced && Boolean(activeMode?.fields.some((f) => f.advanced));
                const visibleFields =
                  activeMode?.fields.filter((f) => !f.advanced || showAdvanced) ?? [];
                return (
                  <>
                    {visibleFields.map((f) => (
                      <DialogInput
                        key={f.key}
                        id={`social-${descriptor.id}-${f.key}`}
                        label={f.label}
                        type={f.secret ? "password" : "text"}
                        value={fields[f.key] ?? ""}
                        onChange={(val) => setField(f.key, val)}
                        placeholder={f.placeholder}
                      />
                    ))}
                    {hasHiddenAdvanced ? (
                      <button
                        type="button"
                        className="pill-btn pill-light pill-sm"
                        data-testid={`social-show-advanced-${descriptor.id}`}
                        style={{ alignSelf: "flex-start" }}
                        onClick={() => setShowAdvanced(true)}
                      >
                        Show advanced options
                      </button>
                    ) : null}
                  </>
                );
              })()}
            </div>
          )}

          {activeMode?.id === "oauth2" &&
          descriptor.id !== "mastodon" &&
          !descriptor.capabilities.requires_https_redirect ? (
            <div style={{ fontSize: 11, color: colors.textFaint }}>
              Redirect URL: <code>{X_OAUTH2_CALLBACK_URL}</code>
            </div>
          ) : null}

          {error ? (
            <div style={{ fontSize: 12, color: colors.danger }} role="alert">
              {error}
            </div>
          ) : null}

          {oauthStatus === "waiting" && oauthFlowId ? (
            <div className="od-row" style={{ gap: 8, alignItems: "center" }}>
              <span style={{ fontSize: 12, color: colors.textSecondary }}>
                Waiting for browser authorization…
              </span>
              <button
                type="button"
                className="pill-btn pill-light pill-sm"
                onClick={async () => {
                  stopPolling();
                  const fid = flowRef.current;
                  flowRef.current = null;
                  setOauthFlowId(null);
                  setOauthStatus("idle");
                  setBusy(false);
                  if (fid) await socialOAuth2Cancel({ flow_id: fid }).catch(() => {});
                }}
              >
                Cancel
              </button>
            </div>
          ) : null}

          {activeMode?.id !== "import_only" ? (
            <div className="od-row" style={{ gap: 8, justifyContent: "flex-end", paddingTop: 2 }}>
              <button type="button" className="pill-btn pill-light pill-sm" onClick={onClose}>
                Cancel
              </button>
              <button
                type="button"
                className="pill-btn pill-dark pill-sm"
                data-testid={`social-connect-${descriptor.id}`}
                disabled={busy}
                onClick={() => void handleConnect()}
              >
                {busy
                  ? activeMode?.id === "oauth2"
                    ? "Waiting…"
                    : "Connecting…"
                  : activeMode?.id === "oauth2"
                    ? `Authorize ${descriptor.display_name}`
                    : `Connect ${descriptor.display_name}`}
              </button>
            </div>
          ) : null}

          <div
            style={{
              marginTop: 6,
              paddingTop: 8,
              borderTop: `1px solid ${colors.ruleSoft}`,
              fontSize: 11,
              color: colors.textFaint,
            }}
          >
            <div>
              <strong>Analytics:</strong> {descriptor.metrics_capability.summary}{" "}
              {descriptor.metrics_capability.honest_note}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
