/**
 * socialAuthDialog.tsx — Connect Social Account
 * Bluesky uses real `social.connect` / `social.disconnect`.
 * X supports dual auth modes (user choice): OAuth 2.0 PKCE (default) and
 * OAuth 1.0a User Context (4-key BYOK).
 * All other platforms are read-only "Coming soon" notices; existing local notes
 * stored on `persona.accounts` are never deleted or overwritten.
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import {
  BLUESKY_APP_PASSWORDS_URL,
  BridgeCallError,
  X_DEVELOPER_CONSOLE_URL,
  X_OAUTH2_CALLBACK_URL,
  openExternalUrl,
  socialConnect,
  socialDisconnect,
  socialXOAuth2Cancel,
  socialXOAuth2Poll,
  socialXOAuth2Start,
} from "../../bridge";

export { BLUESKY_APP_PASSWORDS_URL };
import { MOCK_DESTINATIONS } from "../../bridge-contract.draft";
import { colors, radius, spacing, type as typeTokens } from "../../tokens";
import { PLATFORM_NAME, PlatformMark } from "../icons";
import type { SocialAccountPatch } from "../state/actions";
import {
  defaultPlatformState,
  isPlatformLiveConnected,
  parseXConnectionResponse,
  useBlueskyState,
  useSocialStatusOptional,
  useXState,
  type XAuthMode,
} from "../state/socialStatus";
import { Batch1ConnectSection } from "./Batch1ConnectSection";
import { useWorkbenchData, useWorkbenchDispatch } from "../state/WorkbenchProvider";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogInput, DialogNote, type DialogProps } from "./bits";

const X_OAUTH2_POLL_INTERVAL_MS = 500;
const EXTERNAL_OPEN_FALLBACK_ERROR =
  "Could not open the link in your browser. Please copy and open it manually.";

function containsAnySecret(text: string, secrets: string[]): boolean {
  const lower = text.toLowerCase();
  return secrets.some((s) => s.length > 0 && lower.includes(s.toLowerCase()));
}

function classifyBlueskyError(err: unknown, secret: string): string {
  const raw =
    err instanceof BridgeCallError
      ? `${err.rawMessage ?? ""} ${err.message ?? ""}`.trim()
      : err instanceof Error
        ? err.message.trim()
        : "";
  const lower = raw.toLowerCase();
  const code = err instanceof BridgeCallError ? err.code : undefined;

  if (code === -32004 || lower.includes("core unreachable")) {
    return "Crevv engine is restarting. Please retry in a moment.";
  }
  if (lower.includes("bridge unavailable")) {
    return "Desktop bridge is unavailable. Restart the app and try again.";
  }
  if (lower.includes("credential store") || lower.includes("keyring") || lower.includes("keychain")) {
    return "Credential store is unavailable on this device. Unlock your system keychain and try again.";
  }
  if (
    lower.includes("invalid sign-in credentials") ||
    lower.includes("authenticationrequired") ||
    lower.includes("invalidrequest") ||
    lower.includes("invalid credentials") ||
    lower.includes("unauthorized")
  ) {
    return "Invalid Bluesky handle or app password. Check your credentials and try again.";
  }
  if (
    lower.includes("cannot reach bluesky") ||
    lower.includes("unreachable") ||
    lower.includes("timed out") ||
    lower.includes("timeout") ||
    lower.includes("network") ||
    lower.includes("session expired")
  ) {
    return "Cannot reach Bluesky right now. Check your network connection and try again.";
  }
  if (raw && (!secret || !raw.includes(secret))) {
    return err instanceof BridgeCallError && err.message.trim()
      ? err.message.trim()
      : raw;
  }
  return "Failed to connect Bluesky. Please check your connection and try again.";
}

function classifyXError(err: unknown, secrets: string[]): string {
  const raw =
    err instanceof BridgeCallError
      ? `${err.rawMessage ?? ""} ${err.message ?? ""}`.trim()
      : err instanceof Error
        ? err.message.trim()
        : "";
  const data =
    err instanceof BridgeCallError && err.data && typeof err.data === "object"
      ? (err.data as Record<string, unknown>)
      : null;
  const kind = typeof data?.kind === "string" ? data.kind : undefined;
  const lower = raw.toLowerCase();
  const code = err instanceof BridgeCallError ? err.code : undefined;

  if (code === -32004 || lower.includes("core unreachable")) {
    return "Crevv engine is restarting. Please retry in a moment.";
  }
  if (lower.includes("bridge unavailable")) {
    return "Desktop bridge is unavailable. Restart the app and try again.";
  }
  if (
    kind === "credential_store_unavailable" ||
    lower.includes("credential store") ||
    lower.includes("keyring") ||
    lower.includes("keychain")
  ) {
    return "Credential store unavailable. Please try again later.";
  }
  if (lower.includes("callback port") || lower.includes("address already in use") || lower.includes("port_in_use")) {
    return "Crevv could not open the local callback port. Close the other app using it, or use OAuth 1.0a if your X app has OAuth 1.0a enabled.";
  }
  if (kind === "auth_expired" || lower.includes("rejected the saved api keys") || lower.includes("401")) {
    return "X rejected the API keys. Check the keys and that this computer's clock is correct, then try again.";
  }
  if (lower.includes("missing required permissions") || lower.includes("tweet.write")) {
    return "X authorization is missing required permissions. Reconnect X and approve posting permissions.";
  }
  if (lower.includes("cancelled") || lower.includes("canceled") || lower.includes("could not be verified")) {
    return "X authorization was cancelled or could not be verified. Start Connect again.";
  }
  if (lower.includes("already in progress") || lower.includes("flow_busy")) {
    return "An X authorization flow is already in progress. Cancel it or try again shortly.";
  }
  if (kind === "network" || lower.includes("unreachable") || lower.includes("could not reach")) {
    return "Could not reach X. Check your connection and try again.";
  }
  if (raw && !containsAnySecret(raw, secrets)) {
    return err instanceof BridgeCallError && err.message.trim()
      ? err.message.trim()
      : raw;
  }
  return "Failed to connect X. Please check your credentials and try again.";
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to false.
  }
  return false;
}

export function SocialAuthDialog({ onClose, payload }: DialogProps) {
  const data = useWorkbenchData();
  const dispatch = useWorkbenchDispatch();
  const socialCtx = useSocialStatusOptional();
  const bluesky = useBlueskyState();
  const xState = useXState();

  const platformId =
    (typeof payload?.platformId === "string" ? payload.platformId : undefined) ?? "instagram";
  const requestedPersonaId =
    typeof payload?.personaId === "string" ? payload.personaId : data.activePersonaId;
  const persona = data.personas.find((p) => p.id === requestedPersonaId) ?? data.personas[0];

  const isBluesky = platformId === "bluesky";
  const isX = platformId === "x";
  const blueskyConnected = isBluesky && isPlatformLiveConnected("bluesky", bluesky, xState);
  const xConnected = isX && isPlatformLiveConnected("x", bluesky, xState);
  const platformName =
    PLATFORM_NAME[platformId] ?? MOCK_DESTINATIONS.find((p) => p.id === platformId)?.id ?? platformId;

  // Bluesky state
  const [handle, setHandle] = useState(isBluesky ? (bluesky.handle ?? "") : "");
  const [appPassword, setAppPassword] = useState("");
  const [blueskyState, setBlueskyState] = useState<"idle" | "pending" | "connected" | "failed">(
    blueskyConnected ? "connected" : "idle",
  );

  // X state
  const managingX = isX && xConnected;
  const [switchingMethod, setSwitchingMethod] = useState(false);
  const [xAuthMode, setXAuthMode] = useState<XAuthMode>(
    managingX && xState.authMode === "oauth2" ? "oauth1" : "oauth2",
  );
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [apiSecret, setApiSecret] = useState("");
  const [accessToken, setAccessToken] = useState("");
  const [accessTokenSecret, setAccessTokenSecret] = useState("");
  const [xFlowState, setXFlowState] = useState<"idle" | "waiting" | "pending" | "connected" | "failed">(
    xConnected ? "connected" : "idle",
  );
  const [activeFlowId, setActiveFlowId] = useState<string | null>(null);
  const [callbackCopied, setCallbackCopied] = useState(false);

  // Shared error & external-open fallback state
  const [authError, setAuthError] = useState<string | null>(null);
  const [externalLinkError, setExternalLinkError] = useState<string | null>(null);
  const [fallbackUrl, setFallbackUrl] = useState<string | null>(null);
  const [fallbackCopied, setFallbackCopied] = useState(false);

  const activeFlowIdRef = useRef<string | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const flowCancelledRef = useRef(false);

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const cancelActiveXFlow = useCallback(
    async (flowId?: string | null) => {
      const target = flowId ?? activeFlowIdRef.current;
      clearPollTimer();
      activeFlowIdRef.current = null;
      flowCancelledRef.current = true;
      if (mountedRef.current) setActiveFlowId(null);
      if (!target) return;
      try {
        await socialXOAuth2Cancel({ flow_id: target });
      } catch {
        // Cancellation is best-effort and idempotent on the backend.
      }
    },
    [clearPollTimer],
  );

  // Always release the loopback callback port on unmount.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearPollTimer();
      const pendingFlow = activeFlowIdRef.current;
      if (pendingFlow) {
        activeFlowIdRef.current = null;
        flowCancelledRef.current = true;
        void socialXOAuth2Cancel({ flow_id: pendingFlow }).catch(() => {});
      }
    };
  }, [clearPollTimer]);

  const handleClose = useCallback(() => {
    if (activeFlowIdRef.current) {
      void cancelActiveXFlow(activeFlowIdRef.current);
    }
    onClose();
  }, [cancelActiveXFlow, onClose]);

  const write = (account: SocialAccountPatch, toast: string) => {
    dispatch({
      type: "social/setAccount",
      personaId: persona?.id ?? "",
      platformId,
      account,
      syncStudio: true,
    });
    dispatch({ type: "ui/toast", text: toast });
    onClose();
  };

  const openOfficialPage = async (url: string) => {
    setExternalLinkError(null);
    setFallbackUrl(null);
    setFallbackCopied(false);
    try {
      await openExternalUrl(url);
    } catch {
      if (!mountedRef.current) return;
      setExternalLinkError(EXTERNAL_OPEN_FALLBACK_ERROR);
      setFallbackUrl(url);
    }
  };

  // --- Bluesky handlers ------------------------------------------------------

  const connectBluesky = async () => {
    const trimmedHandle = handle.trim();
    if (!trimmedHandle) {
      const msg = "Enter your Bluesky handle (for example, yourname.bsky.social).";
      setBlueskyState("failed");
      setAuthError(msg);
      dispatch({ type: "ui/toast", text: msg });
      return;
    }
    if (!appPassword) {
      const msg = "Enter your Bluesky app password.";
      setBlueskyState("failed");
      setAuthError(msg);
      dispatch({ type: "ui/toast", text: msg });
      return;
    }
    const secret = appPassword;
    setAuthError(null);
    setBlueskyState("pending");
    try {
      const next = socialCtx
        ? await socialCtx.connectBluesky(trimmedHandle, secret)
        : await socialConnect({ platform: "bluesky", identifier: trimmedHandle, password: secret });
      setBlueskyState("connected");
      const nextHandle =
        next &&
        typeof next === "object" &&
        "handle" in next &&
        typeof (next as { handle?: unknown }).handle === "string"
          ? (next as { handle: string }).handle
          : trimmedHandle;
      write(
        {
          connected: true,
          handle: nextHandle,
          followers: "",
          isDefault: true,
        },
        `Connected ${platformName}`,
      );
    } catch (err) {
      const msg = classifyBlueskyError(err, secret);
      setBlueskyState("failed");
      setAuthError(msg);
      dispatch({ type: "ui/toast", text: msg });
    } finally {
      // Never keep the app password in component state after the call.
      setAppPassword("");
    }
  };

  const disconnectBluesky = async () => {
    setAuthError(null);
    try {
      if (socialCtx) {
        await socialCtx.disconnectBluesky();
      } else {
        await socialDisconnect({ platform: "bluesky" });
      }
      setBlueskyState("idle");
      write(
        { connected: false, handle: "", followers: "", isDefault: false },
        `Disconnected ${platformName}`,
      );
    } catch (err) {
      const msg = classifyBlueskyError(err, "");
      setAuthError(msg);
      dispatch({ type: "ui/toast", text: msg });
    }
  };

  // --- X handlers ------------------------------------------------------------

  const schedulePoll = useCallback(
    (flowId: string, secrets: string[]) => {
      clearPollTimer();
      pollTimerRef.current = setTimeout(() => {
        if (!mountedRef.current || flowCancelledRef.current || activeFlowIdRef.current !== flowId) {
          return;
        }
        void (async () => {
          try {
            const res = await socialXOAuth2Poll({ flow_id: flowId });
            if (!mountedRef.current || flowCancelledRef.current || activeFlowIdRef.current !== flowId) {
              return;
            }
            if (res.status === "pending") {
              schedulePoll(flowId, secrets);
              return;
            }
            activeFlowIdRef.current = null;
            setActiveFlowId(null);
            clearPollTimer();

            if (res.status === "connected") {
              const nextState = {
                status: "connected" as const,
                handle: res.handle || null,
                userId: res.user_id || null,
                authMode: "oauth2" as const,
                checkedAt: res.checked_at || new Date().toISOString(),
              };
              socialCtx?.setXConnection(nextState);
              setXFlowState("connected");
              setClientId("");
              setClientSecret("");
              write(
                {
                  connected: true,
                  handle: res.handle || "",
                  followers: "",
                  isDefault: true,
                },
                "Connected X (Twitter)",
              );
              return;
            }
            if (res.status === "cancelled" || res.status === "expired") {
              const msg = "X authorization was cancelled or could not be verified. Start Connect again.";
              setXFlowState("failed");
              setAuthError(msg);
              dispatch({ type: "ui/toast", text: msg });
              return;
            }
            const safeMsg =
              res.status === "failed" && res.message && !containsAnySecret(res.message, secrets)
                ? res.message
                : "X authorization was cancelled or could not be verified. Start Connect again.";
            setXFlowState("failed");
            setAuthError(safeMsg);
            dispatch({ type: "ui/toast", text: safeMsg });
          } catch (err) {
            if (!mountedRef.current || flowCancelledRef.current || activeFlowIdRef.current !== flowId) {
              return;
            }
            activeFlowIdRef.current = null;
            setActiveFlowId(null);
            clearPollTimer();
            const msg = classifyXError(err, secrets);
            setXFlowState("failed");
            setAuthError(msg);
            dispatch({ type: "ui/toast", text: msg });
          }
        })();
      }, X_OAUTH2_POLL_INTERVAL_MS);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [clearPollTimer, dispatch, socialCtx],
  );

  const connectXOAuth2 = async () => {
    const trimmedClientId = clientId.trim();
    const secretVal = clientSecret;
    if (!trimmedClientId) {
      const msg =
        "Enter your X OAuth 2.0 Client ID first. Use Open X Developer Console to create or view your app.";
      setXFlowState("failed");
      setAuthError(msg);
      return;
    }
    setAuthError(null);
    setExternalLinkError(null);
    setFallbackUrl(null);
    setXFlowState("pending");
    flowCancelledRef.current = false;
    const secrets = secretVal ? [secretVal, trimmedClientId] : [trimmedClientId];
    try {
      const startRes = await socialXOAuth2Start({
        client_id: trimmedClientId,
        ...(secretVal.trim() ? { client_secret: secretVal.trim() } : {}),
      });
      if (!mountedRef.current || flowCancelledRef.current) {
        void socialXOAuth2Cancel({ flow_id: startRes.flow_id }).catch(() => {});
        return;
      }
      activeFlowIdRef.current = startRes.flow_id;
      setActiveFlowId(startRes.flow_id);
      setXFlowState("waiting");
      // Immediately attempt to open the X authorization page in the system browser.
      try {
        await openExternalUrl(startRes.authorize_url);
      } catch {
        if (mountedRef.current) {
          setExternalLinkError(EXTERNAL_OPEN_FALLBACK_ERROR);
          setFallbackUrl(startRes.authorize_url);
        }
      }
      schedulePoll(startRes.flow_id, secrets);
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = classifyXError(err, secrets);
      setXFlowState("failed");
      setAuthError(msg);
      dispatch({ type: "ui/toast", text: msg });
    } finally {
      // Never retain client_secret in component state after starting the flow.
      setClientSecret("");
    }
  };

  const handleCancelXOAuth2 = async () => {
    await cancelActiveXFlow(activeFlowIdRef.current);
    setXFlowState("idle");
    setAuthError(null);
    setExternalLinkError(null);
    setFallbackUrl(null);
  };

  const connectXOAuth1 = async () => {
    const k1 = apiKey.trim();
    const k2 = apiSecret.trim();
    const k3 = accessToken.trim();
    const k4 = accessTokenSecret.trim();
    if (!k1 || !k2 || !k3 || !k4) {
      const msg = "Enter all four OAuth 1.0a keys before connecting X.";
      setXFlowState("failed");
      setAuthError(msg);
      return;
    }
    const secrets = [k1, k2, k3, k4];
    setAuthError(null);
    setXFlowState("pending");
    try {
      const next = socialCtx
        ? await socialCtx.connectXOAuth1({
            api_key: k1,
            api_secret: k2,
            access_token: k3,
            access_token_secret: k4,
          })
        : parseXConnectionResponse(
            await socialConnect({
              platform: "x",
              auth_mode: "oauth1",
              api_key: k1,
              api_secret: k2,
              access_token: k3,
              access_token_secret: k4,
            }),
          );
      setXFlowState("connected");
      write(
        {
          connected: true,
          handle: next.handle || "",
          followers: "",
          isDefault: true,
        },
        "Connected X (Twitter)",
      );
    } catch (err) {
      const msg = classifyXError(err, secrets);
      setXFlowState("failed");
      setAuthError(msg);
      dispatch({ type: "ui/toast", text: msg });
    } finally {
      // Immediately clear all four key values from React state after submit.
      setApiKey("");
      setApiSecret("");
      setAccessToken("");
      setAccessTokenSecret("");
    }
  };

  const disconnectX = async () => {
    setAuthError(null);
    try {
      const wasOAuth1 = xState.authMode === "oauth1";
      const res = socialCtx
        ? await socialCtx.disconnectX()
        : ((await socialDisconnect({ platform: "x" })) as { remote_deleted?: boolean } | undefined);
      setXFlowState("idle");
      const toast =
        wasOAuth1 || res?.remote_deleted === false
          ? "Disconnected X (Twitter). You can also revoke access in your X app settings."
          : "Disconnected X (Twitter)";
      write(
        { connected: false, handle: "", followers: "", isDefault: false },
        toast,
      );
    } catch (err) {
      const msg = classifyXError(err, []);
      setAuthError(msg);
      dispatch({ type: "ui/toast", text: msg });
    }
  };

  const renderExternalFallback = () =>
    externalLinkError ? (
      <div
        className="od-stack"
        data-testid="external-url-error"
        role="alert"
        style={{ "--od-gap": "6px", fontSize: 12, color: "var(--danger, #c62828)" } as CSSProperties}
      >
        <div>{externalLinkError}</div>
        {fallbackUrl ? (
          <div className="od-row" style={{ gap: 6, flexWrap: "wrap" }}>
            <code
              data-testid="external-url-fallback"
              style={{
                fontSize: 11,
                padding: "4px 6px",
                borderRadius: 6,
                background: "var(--ground-subtle)",
                border: "1px solid var(--rule-soft)",
                wordBreak: "break-all",
                color: "var(--ink-ui)",
              }}
            >
              {fallbackUrl}
            </code>
            <button
              type="button"
              className="pill-btn pill-light pill-sm"
              data-testid="external-url-copy-btn"
              onClick={() => {
                void copyText(fallbackUrl).then((ok) => {
                  if (ok && mountedRef.current) setFallbackCopied(true);
                });
              }}
            >
              {fallbackCopied ? "Copied" : "Copy URL"}
            </button>
          </div>
        ) : null}
      </div>
    ) : null;

  // --- Branch 1: Batch-1 registry-driven platforms or Coming soon ------------

  if (!isBluesky && !isX) {
    const batch1Desc = socialCtx?.getDescriptor(platformId);
    if (batch1Desc) {
      const conn = socialCtx?.accounts[platformId] ?? defaultPlatformState(platformId);
      return (
        <Modal id="socialAuthDialog" title={DIALOG_TITLES.socialAuthDialog} onClose={handleClose}>
          <div className="od-stack" style={{ "--od-gap": "12px" } as CSSProperties}>
            <div className="od-row" data-testid="social-platform" style={{ gap: 10 }}>
              <PlatformMark id={platformId} size={18} />
              <div>
                <strong>{batch1Desc.display_name}</strong>
              </div>
            </div>
            <Batch1ConnectSection
              descriptor={batch1Desc}
              connection={conn}
              onConnectionChange={(next) => socialCtx?.setPlatformConnection(platformId, next)}
              onToast={(text) => dispatch({ type: "ui/toast", text })}
              onClose={handleClose}
              draftMarkdown={typeof payload?.draftMarkdown === "string" ? payload.draftMarkdown : undefined}
            />
          </div>
        </Modal>
      );
    }
    return (
      <Modal id="socialAuthDialog" title={DIALOG_TITLES.socialAuthDialog} onClose={handleClose}>
        <div className="od-stack" style={{ "--od-gap": "12px" } as CSSProperties}>
          <div className="od-row" data-testid="social-platform" style={{ gap: 10 }}>
            <PlatformMark id={platformId} size={18} />
            <div>
              <strong>{platformName}</strong>
              <div style={{ marginTop: 4 }}>
                <span className="badge-pill badge-soon" data-testid="social-coming-soon-badge">
                  Coming soon
                </span>
              </div>
            </div>
          </div>
          <DialogNote id="social-auth-note">
            {platformName} integration is coming soon.
          </DialogNote>
          <div className="od-row" style={{ justifyContent: "flex-end", paddingTop: 2 }}>
            <button
              type="button"
              className="pill-btn pill-light pill-sm"
              data-testid="social-close-btn"
              onClick={handleClose}
            >
              Close
            </button>
          </div>
        </div>
      </Modal>
    );
  }

  // --- Branch 2: X (dual auth mode: OAuth 2.0 PKCE + OAuth 1.0a) -------------

  if (isX) {
    const modeLabel =
      xState.authMode === "oauth1" ? "Connected via OAuth 1.0a" : "Connected via OAuth 2.0";
    const showManageSummary = managingX && !switchingMethod;

    return (
      <Modal id="socialAuthDialog" title={DIALOG_TITLES.socialAuthDialog} onClose={handleClose}>
        <div className="od-stack" style={{ "--od-gap": "12px" } as CSSProperties}>
          <div className="od-row" data-testid="social-platform" style={{ gap: 10 }}>
            <PlatformMark id="x" size={18} />
            <div>
              <strong>
                {platformName}
                {persona ? ` for ${persona.name}` : ""}
              </strong>
            </div>
          </div>

          <DialogNote id="social-x-password-warning">
            Crevv connects to X with developer credentials from your own X developer app. Never enter your X account password here.
          </DialogNote>

          {showManageSummary ? (
            <div className="od-stack" style={{ "--od-gap": "10px" } as CSSProperties} data-testid="social-x-manage">
              <div className="card-subtle od-stack" style={{ "--od-gap": "4px" } as CSSProperties}>
                <div className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}>
                  <span className="badge-pill badge-active" data-testid="social-x-mode-badge">
                    {modeLabel}
                  </span>
                  {xState.handle ? <strong>@{xState.handle}</strong> : null}
                </div>
                <div style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                  Switching methods replaces your saved X credentials only after the new connection succeeds.
                </div>
              </div>
              {authError ? (
                <div
                  data-testid="social-auth-error"
                  role="alert"
                  style={{ fontSize: 12, color: "var(--danger, #c62828)" }}
                >
                  {authError}
                </div>
              ) : null}
              <div className="od-row" style={{ justifyContent: "space-between", paddingTop: 2 }}>
                <button
                  type="button"
                  className="pill-btn pill-danger pill-sm"
                  data-testid="social-x-disconnect"
                  onClick={disconnectX}
                >
                  Disconnect
                </button>
                <div className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}>
                  <button
                    type="button"
                    className="pill-btn pill-light pill-sm"
                    data-testid="social-x-switch-method"
                    onClick={() => {
                      setAuthError(null);
                      setSwitchingMethod(true);
                      setXAuthMode(xState.authMode === "oauth2" ? "oauth1" : "oauth2");
                      setXFlowState("idle");
                    }}
                  >
                    Switch method
                  </button>
                  <button
                    type="button"
                    className="pill-btn pill-dark pill-sm"
                    data-testid="social-close-btn"
                    onClick={handleClose}
                  >
                    Done
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="od-stack" style={{ "--od-gap": "12px" } as CSSProperties}>
              <fieldset
                style={{ border: "none", padding: 0, margin: 0, display: "grid", gap: 6 }}
                disabled={xFlowState === "waiting" || xFlowState === "pending"}
              >
                <legend className="field-label" style={{ marginBottom: 4 }}>
                  Connection method
                </legend>
                <div className="od-row" style={{ gap: 14, flexWrap: "wrap" }}>
                  <label className="od-row" style={{ gap: 6, fontSize: 12.5, cursor: "pointer" }}>
                    <input
                      type="radio"
                      name="x-auth-mode"
                      value="oauth2"
                      checked={xAuthMode === "oauth2"}
                      data-testid="social-x-mode-oauth2"
                      onChange={() => {
                        setXAuthMode("oauth2");
                        setAuthError(null);
                        setExternalLinkError(null);
                        setFallbackUrl(null);
                      }}
                    />
                    <span>OAuth 2.0 (recommended)</span>
                  </label>
                  <label className="od-row" style={{ gap: 6, fontSize: 12.5, cursor: "pointer" }}>
                    <input
                      type="radio"
                      name="x-auth-mode"
                      value="oauth1"
                      checked={xAuthMode === "oauth1"}
                      data-testid="social-x-mode-oauth1"
                      onChange={() => {
                        setXAuthMode("oauth1");
                        setAuthError(null);
                        setExternalLinkError(null);
                        setFallbackUrl(null);
                      }}
                    />
                    <span>OAuth 1.0a (API keys)</span>
                  </label>
                </div>
              </fieldset>

              {xAuthMode === "oauth2" ? (
                <div className="od-stack" style={{ "--od-gap": "10px" } as CSSProperties} data-testid="social-x-oauth2-form">
                  <div className="od-row" style={{ alignItems: "flex-end", gap: 8, flexWrap: "wrap" }}>
                    <div style={{ flex: 1, minWidth: 200 }}>
                      <DialogInput
                        id="social-x-client-id"
                        label="Client ID"
                        placeholder="e.g. your_oauth2_client_id"
                        value={clientId}
                        onChange={(val) => {
                          setClientId(val);
                          if (authError) setAuthError(null);
                        }}
                      />
                    </div>
                    <button
                      type="button"
                      className="pill-btn pill-light pill-sm"
                      data-testid="social-x-open-console-btn"
                      onClick={() => void openOfficialPage(X_DEVELOPER_CONSOLE_URL)}
                    >
                      Open X Developer Console ↗
                    </button>
                  </div>

                  <DialogInput
                    id="social-x-client-secret"
                    label="Client Secret (optional)"
                    type="password"
                    placeholder="Only for confidential clients"
                    value={clientSecret}
                    onChange={(val) => {
                      setClientSecret(val);
                      if (authError) setAuthError(null);
                    }}
                  />

                  <DialogNote id="social-x-oauth2-guide">
                    Create an app in the X Developer Console, set it up as a Native App, and add the callback URL shown below.
                  </DialogNote>

                  <div className="od-row" style={{ justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                    <code
                      data-testid="social-x-callback-url"
                      style={{
                        fontSize: 11.5,
                        padding: "5px 8px",
                        borderRadius: 6,
                        background: "var(--ground-subtle)",
                        border: "1px solid var(--rule-soft)",
                        flex: 1,
                        minWidth: 200,
                      }}
                    >
                      {X_OAUTH2_CALLBACK_URL}
                    </code>
                    <button
                      type="button"
                      className="pill-btn pill-light pill-sm"
                      data-testid="social-x-copy-callback"
                      onClick={() => {
                        void copyText(X_OAUTH2_CALLBACK_URL).then((ok) => {
                          if (ok && mountedRef.current) setCallbackCopied(true);
                        });
                      }}
                    >
                      {callbackCopied ? "Copied" : "Copy callback URL"}
                    </button>
                  </div>

                  {xFlowState === "waiting" ? (
                    <div
                      data-testid="social-x-waiting"
                      role="status"
                      style={{ fontSize: 12.5, color: "var(--ink-ui)" }}
                    >
                      Waiting for authorization in your browser…
                    </div>
                  ) : null}

                  {renderExternalFallback()}

                  {authError ? (
                    <div
                      data-testid="social-auth-error"
                      role="alert"
                      style={{ fontSize: 12, color: "var(--danger, #c62828)" }}
                    >
                      {authError}
                    </div>
                  ) : null}

                  <div className="od-row" style={{ justifyContent: "space-between", paddingTop: 2 }}>
                    {xConnected ? (
                      <button
                        type="button"
                        className="pill-btn pill-danger pill-sm"
                        data-testid="social-x-disconnect"
                        onClick={disconnectX}
                        disabled={xFlowState === "waiting" || xFlowState === "pending"}
                      >
                        Disconnect
                      </button>
                    ) : (
                      <span />
                    )}
                    <div className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}>
                      {xFlowState === "waiting" && activeFlowId ? (
                        <button
                          type="button"
                          className="pill-btn pill-light pill-sm"
                          data-testid="social-x-cancel-btn"
                          onClick={() => void handleCancelXOAuth2()}
                        >
                          Cancel
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="pill-btn pill-dark pill-sm"
                          data-testid="social-connect-x-oauth2"
                          data-status={xFlowState}
                          disabled={xFlowState === "pending"}
                          onClick={() => void connectXOAuth2()}
                        >
                          Connect with X
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="od-stack" style={{ "--od-gap": "10px" } as CSSProperties} data-testid="social-x-oauth1-form">
                  <div className="od-row" style={{ justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="pill-btn pill-light pill-sm"
                      data-testid="social-x-open-console-btn"
                      onClick={() => void openOfficialPage(X_DEVELOPER_CONSOLE_URL)}
                    >
                      Open X Developer Console ↗
                    </button>
                    <span style={{ fontSize: 11.5, color: "var(--ink-muted)", flex: 1, minWidth: 180 }}>
                      Open your app in the X Developer Console, then open Keys and Tokens and copy the four values.
                    </span>
                  </div>

                  <DialogInput
                    id="social-x-api-key"
                    label="API Key"
                    type="password"
                    placeholder="Paste your API Key"
                    value={apiKey}
                    onChange={(val) => {
                      setApiKey(val);
                      if (authError) setAuthError(null);
                    }}
                  />
                  <DialogInput
                    id="social-x-api-secret"
                    label="API Secret"
                    type="password"
                    placeholder="Paste your API Secret"
                    value={apiSecret}
                    onChange={(val) => {
                      setApiSecret(val);
                      if (authError) setAuthError(null);
                    }}
                  />
                  <DialogInput
                    id="social-x-access-token"
                    label="Access Token"
                    type="password"
                    placeholder="Paste your Access Token"
                    value={accessToken}
                    onChange={(val) => {
                      setAccessToken(val);
                      if (authError) setAuthError(null);
                    }}
                  />
                  <DialogInput
                    id="social-x-access-token-secret"
                    label="Access Token Secret"
                    type="password"
                    placeholder="Paste your Access Token Secret"
                    value={accessTokenSecret}
                    onChange={(val) => {
                      setAccessTokenSecret(val);
                      if (authError) setAuthError(null);
                    }}
                  />

                  <DialogNote id="social-x-oauth1-note">
                    Copy these four values from your X app&apos;s Keys and Tokens page. They are not your X account password.
                  </DialogNote>
                  <div
                    data-testid="social-x-oauth1-retirement"
                    style={{ fontSize: 11.5, color: "var(--amber, #9a6700)" }}
                  >
                    OAuth 1.0a only works for X apps that have it enabled, and X plans to retire OAuth 1.0a on 2027-03-31. Use OAuth 2.0 for new apps.
                  </div>

                  {renderExternalFallback()}

                  {authError ? (
                    <div
                      data-testid="social-auth-error"
                      role="alert"
                      style={{ fontSize: 12, color: "var(--danger, #c62828)" }}
                    >
                      {authError}
                    </div>
                  ) : null}

                  <div className="od-row" style={{ justifyContent: "space-between", paddingTop: 2 }}>
                    {xConnected ? (
                      <button
                        type="button"
                        className="pill-btn pill-danger pill-sm"
                        data-testid="social-x-disconnect"
                        onClick={disconnectX}
                      >
                        Disconnect
                      </button>
                    ) : (
                      <span />
                    )}
                    <button
                      type="button"
                      className="pill-btn pill-dark pill-sm"
                      data-testid="social-connect-x-oauth1"
                      data-status={xFlowState}
                      disabled={xFlowState === "pending"}
                      onClick={() => void connectXOAuth1()}
                    >
                      Connect X
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </Modal>
    );
  }

  // --- Branch 3: Bluesky -----------------------------------------------------

  return (
    <Modal id="socialAuthDialog" title={DIALOG_TITLES.socialAuthDialog} onClose={handleClose}>
      <div className="od-stack" style={{ "--od-gap": "12px" } as CSSProperties}>
        <div className="od-row" data-testid="social-platform" style={{ gap: 10 }}>
          <PlatformMark id={platformId} size={18} />
          <div>
            <strong>
              {platformName}
              {persona ? ` for ${persona.name}` : ""}
            </strong>
          </div>
        </div>
        <div
          data-testid="social-bluesky-guidance"
          style={{
            display: "grid",
            gap: spacing.md,
            padding: spacing.xl,
            borderRadius: radius.inner,
            background: colors.fieldBg,
            border: `1px solid ${colors.ruleMid}`,
          }}
        >
          <div style={{ display: "grid", gap: spacing.xs }}>
            <div
              style={{
                fontSize: typeTokens.label,
                fontWeight: 600,
                color: colors.amber,
                lineHeight: 1.4,
              }}
            >
              Do not enter your main Bluesky account password.
            </div>
            <div
              style={{
                fontSize: typeTokens.caption,
                color: colors.inkMuted,
                lineHeight: 1.45,
              }}
            >
              Use an App Password instead. Go to{" "}
              <span style={{ color: colors.inkUi }}>
                Settings → Privacy and Security → App Passwords → Add App Password.
              </span>{" "}
              Then copy and paste the generated password below.
            </div>
          </div>
          <div className="od-row" style={{ flexWrap: "wrap", gap: spacing.md }}>
            <button
              type="button"
              title={BLUESKY_APP_PASSWORDS_URL}
              data-testid="social-bluesky-open-passwords-btn"
              onClick={() => void openOfficialPage(BLUESKY_APP_PASSWORDS_URL)}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: spacing.sm,
                padding: `${spacing.sm} ${spacing.xl}`,
                borderRadius: radius.pill,
                background: colors.accentSoft,
                border: `1px solid ${colors.accentTint28}`,
                color: colors.accent,
                fontSize: typeTokens.label,
                fontWeight: 600,
                cursor: "pointer",
                transition: "background 140ms ease, border-color 140ms ease",
              }}
            >
              Open Bluesky App Passwords ↗
            </button>
          </div>
        </div>
        <DialogInput
          id="social-handle"
          label="Bluesky handle"
          placeholder="yourname.bsky.social"
          value={handle}
          onChange={(val) => {
            setHandle(val);
            if (authError) setAuthError(null);
          }}
        />
        <div className="od-stack" style={{ "--od-gap": "6px" } as CSSProperties}>
          <DialogInput
            id="social-app-password"
            label="App password"
            placeholder="xxxx-xxxx-xxxx-xxxx"
            value={appPassword}
            onChange={(val) => {
              setAppPassword(val);
              if (authError) setAuthError(null);
            }}
            type="password"
          />
          <div
            data-testid="social-bluesky-password-warning"
            style={{ fontSize: 11.5, color: "var(--ink-ui)" }}
          >
            Use a Bluesky app password, not your main Bluesky password.
          </div>
        </div>
        <DialogNote id="social-auth-note">
          Sign in explicitly with your Bluesky handle and an App Password (not your main password).
        </DialogNote>
        {renderExternalFallback()}
        {authError ? (
          <div
            data-testid="social-auth-error"
            role="alert"
            style={{ fontSize: 12, color: "var(--danger, #c62828)" }}
          >
            {authError}
          </div>
        ) : null}
        <div className="od-row" style={{ justifyContent: "space-between", paddingTop: 2 }}>
          {blueskyConnected ? (
            <button
              type="button"
              className="pill-btn pill-danger pill-sm"
              data-testid="social-disconnect"
              onClick={disconnectBluesky}
            >
              Disconnect
            </button>
          ) : (
            <span />
          )}
          <button
            type="button"
            className="pill-btn pill-dark pill-sm"
            data-testid="social-connect-bluesky"
            data-status={blueskyState}
            data-failure-key="ui.social.connect_failed"
            onClick={connectBluesky}
          >
            {blueskyConnected ? "Reconnect Bluesky" : "Connect Bluesky"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
