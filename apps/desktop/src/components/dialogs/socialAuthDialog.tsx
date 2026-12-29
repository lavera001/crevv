/**
 * socialAuthDialog.tsx — Connect Social Account
 * Bluesky uses real `social.connect` / `social.disconnect`.
 * All other platforms are read-only "Coming soon" notices; existing local notes
 * stored on `persona.accounts` are never deleted or overwritten.
 */
import { useState, type CSSProperties, type MouseEvent } from "react";
import { BridgeCallError, socialConnect, socialDisconnect } from "../../bridge";
import { MOCK_DESTINATIONS } from "../../bridge-contract.draft";
import { colors, fonts, radius, spacing, type as typeTokens } from "../../tokens";
import { PLATFORM_NAME, PlatformMark } from "../icons";
import type { SocialAccountPatch } from "../state/actions";
import {
  isPlatformLiveConnectable,
  isPlatformLiveConnected,
  useBlueskyState,
  useSocialStatusOptional,
} from "../state/socialStatus";
import { useWorkbenchData, useWorkbenchDispatch } from "../state/WorkbenchProvider";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogInput, DialogNote, type DialogProps } from "./bits";

export const BLUESKY_APP_PASSWORDS_URL = "https://bsky.app/settings/app-passwords";
export const OPEN_BLUESKY_APP_PASSWORDS_CMD = "open_bluesky_app_passwords";

function extractOpenErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (typeof err === "string" && err.trim()) return err.trim();
  return "Could not open your system browser automatically.";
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
    return "Core unreachable: make sure crevv-core is running";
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

export function SocialAuthDialog({ onClose, payload }: DialogProps) {
  const data = useWorkbenchData();
  const dispatch = useWorkbenchDispatch();
  const socialCtx = useSocialStatusOptional();
  const bluesky = useBlueskyState();
  const platformId =
    (typeof payload?.platformId === "string" ? payload.platformId : undefined) ?? "instagram";
  const requestedPersonaId =
    typeof payload?.personaId === "string" ? payload.personaId : data.activePersonaId;
  const persona = data.personas.find((p) => p.id === requestedPersonaId) ?? data.personas[0];
  const isBluesky = isPlatformLiveConnectable(platformId);
  const blueskyConnected = isPlatformLiveConnected(platformId, bluesky);
  const platformName = PLATFORM_NAME[platformId] ?? MOCK_DESTINATIONS.find((p) => p.id === platformId)?.id ?? platformId;

  const [handle, setHandle] = useState(isBluesky ? (bluesky.handle ?? "") : "");
  const [appPassword, setAppPassword] = useState("");
  const [authError, setAuthError] = useState<string | null>(null);
  const [openingAppPasswords, setOpeningAppPasswords] = useState(false);
  const [openAppPasswordsError, setOpenAppPasswordsError] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const [blueskyState, setBlueskyState] = useState<"idle" | "pending" | "connected" | "failed">(
    blueskyConnected ? "connected" : "idle",
  );

  const handleOpenAppPasswords = async (event: MouseEvent<HTMLAnchorElement>) => {
    const tauriInvoke =
      typeof window !== "undefined" ? window.__TAURI_INTERNALS__?.invoke : undefined;
    if (typeof tauriInvoke !== "function") {
      setOpenAppPasswordsError(null);
      return;
    }
    event.preventDefault();
    if (openingAppPasswords) return;
    setOpenAppPasswordsError(null);
    setCopyStatus("idle");
    setOpeningAppPasswords(true);
    try {
      await tauriInvoke(OPEN_BLUESKY_APP_PASSWORDS_CMD);
    } catch (err) {
      setOpenAppPasswordsError(extractOpenErrorMessage(err));
    } finally {
      setOpeningAppPasswords(false);
    }
  };

  const handleCopyAppPasswordsUrl = async () => {
    try {
      if (!navigator.clipboard?.writeText) {
        setCopyStatus("failed");
        return;
      }
      await navigator.clipboard.writeText(BLUESKY_APP_PASSWORDS_URL);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("failed");
    }
  };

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

  const connectBluesky = async () => {
    const trimmedHandle = handle.trim();
    if (!trimmedHandle) {
      const msg = "Enter your Bluesky handle (for example, name.bsky.social).";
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
        next && typeof next === "object" && "handle" in next && typeof (next as { handle?: unknown }).handle === "string"
          ? ((next as { handle: string }).handle)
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

  if (!isBluesky) {
    return (
      <Modal id="socialAuthDialog" title={DIALOG_TITLES.socialAuthDialog} onClose={onClose}>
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
            {platformName} integration is coming soon. Only Bluesky supports live connection right now.
          </DialogNote>
          <div className="od-row" style={{ justifyContent: "flex-end", paddingTop: 2 }}>
            <button
              type="button"
              className="pill-btn pill-light pill-sm"
              data-testid="social-close-btn"
              onClick={onClose}
            >
              Close
            </button>
          </div>
        </div>
      </Modal>
    );
  }

  return (
    <Modal id="socialAuthDialog" title={DIALOG_TITLES.socialAuthDialog} onClose={onClose}>
      <div className="od-stack" style={{ "--od-gap": "12px" } as CSSProperties}>
        <div className="od-row" data-testid="social-platform" style={{ gap: 10 }}>
          <PlatformMark id={platformId} size={18} />
          <div>
            <strong>{platformName}{persona ? ` for ${persona.name}` : ""}</strong>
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
                Settings → Privacy and Security → App Passwords → Add App Password
              </span>
              , then copy and paste the generated password below.
            </div>
          </div>
          <div className="od-row" style={{ flexWrap: "wrap", gap: spacing.md }}>
            <a
              href={BLUESKY_APP_PASSWORDS_URL}
              target="_blank"
              rel="noopener noreferrer"
              title={BLUESKY_APP_PASSWORDS_URL}
              data-testid="social-open-app-passwords"
              aria-disabled={openingAppPasswords || undefined}
              onClick={handleOpenAppPasswords}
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
                textDecoration: "none",
                cursor: openingAppPasswords ? "progress" : "pointer",
                opacity: openingAppPasswords ? 0.72 : 1,
                transition: "background 140ms ease, border-color 140ms ease",
              }}
            >
              {openingAppPasswords ? "Opening Bluesky…" : "Open Bluesky App Passwords ↗"}
            </a>
          </div>
          {openAppPasswordsError ? (
            <div
              role="alert"
              data-testid="social-open-app-passwords-error"
              style={{
                display: "grid",
                gap: spacing.sm,
                padding: spacing.md,
                borderRadius: radius.chip,
                background: colors.redBg,
                border: `1px solid ${colors.danger}`,
                color: colors.redInk,
                fontSize: typeTokens.caption,
                lineHeight: 1.4,
              }}
            >
              <div>
                Could not open your browser automatically. Open this address manually:{" "}
                <span style={{ color: colors.inkMuted }}>{openAppPasswordsError}</span>
              </div>
              <div
                className="od-row"
                style={{
                  justifyContent: "space-between",
                  gap: spacing.md,
                  flexWrap: "wrap",
                }}
              >
                <code
                  data-testid="social-app-passwords-url"
                  style={{
                    fontFamily: fonts.mono,
                    fontSize: typeTokens.label,
                    color: colors.inkStrong,
                    background: colors.consoleBg,
                    border: `1px solid ${colors.consoleBorder}`,
                    borderRadius: radius.small,
                    padding: `${spacing.xs} ${spacing.md}`,
                    userSelect: "all",
                    wordBreak: "break-all",
                  }}
                >
                  {BLUESKY_APP_PASSWORDS_URL}
                </code>
                <button
                  type="button"
                  className="pill-btn pill-light pill-sm"
                  data-testid="social-copy-app-passwords-url"
                  onClick={handleCopyAppPasswordsUrl}
                >
                  {copyStatus === "copied"
                    ? "Copied"
                    : copyStatus === "failed"
                      ? "Copy failed"
                      : "Copy URL"}
                </button>
              </div>
            </div>
          ) : null}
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
        <div className="od-stack" style={{ "--od-gap": "8px" } as CSSProperties}>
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
        </div>
        <DialogNote id="social-auth-note">
          Sign in explicitly with your Bluesky handle and an App Password (not your main password).
        </DialogNote>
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
