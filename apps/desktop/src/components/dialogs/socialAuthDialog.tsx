/**
 * socialAuthDialog.tsx — Connect Social Account（施工图 §3 #13；CV-49 D26–D27）
 * 负责：普通平台 Handle 写回（connected/handle/followers/isDefault）、BYO webhook
 * Endpoint+Token 本地演示凭据（不出网、不明文持久化）、Disconnect 直接清账号、
 * 三种路径均经 social/setAccount 同步 studio 平台过滤。
 * 不负责：真实 OAuth / 探测 / 出网；不负责外壳与关闭路径。
 */
import { useState, type CSSProperties } from "react";
import { socialConnect, socialDisconnect } from "../../bridge";
import { MOCK_DESTINATIONS } from "../../bridge-contract.draft";
import { PLATFORM_NAME, PlatformMark } from "../icons";
import type { SocialAccountPatch } from "../state/actions";
import {
  LOCAL_NOTE_BADGE,
  isPlatformLiveConnected,
  useBlueskyState,
  useSocialStatusOptional,
} from "../state/socialStatus";
import { useWorkbenchData, useWorkbenchDispatch } from "../state/WorkbenchProvider";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogInput, DialogNote, type DialogProps } from "./bits";

/** BYO_PLATFORMS（原型 telegram / discord / slack / whatsapp）走 webhook 分支。 */
const BYO_PLATFORMS = new Set(["telegram", "discord", "slack", "whatsapp"]);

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
  const existing = (persona?.accounts?.[platformId] ?? {}) as SocialAccountPatch;
  const isByo = BYO_PLATFORMS.has(platformId);
  const isBluesky = platformId === "bluesky";
  const blueskyConnected = isPlatformLiveConnected(platformId, bluesky);
  const platformName = PLATFORM_NAME[platformId] ?? MOCK_DESTINATIONS.find((p) => p.id === platformId)?.id ?? platformId;
  const defaultHandle = isBluesky ? "" : `@${(persona?.name ?? "creator").toLowerCase().replace(/\s+/g, "")}`;

  const [handle, setHandle] = useState(
    (isBluesky ? bluesky.handle : existing?.handle) || defaultHandle,
  );
  const [endpoint, setEndpoint] = useState(existing?.endpoint ?? "");
  const [token, setToken] = useState(existing?.channel ?? "");
  const [appPassword, setAppPassword] = useState("");
  const [blueskyState, setBlueskyState] = useState<"idle" | "pending" | "connected" | "failed">(
    blueskyConnected ? "connected" : "idle",
  );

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
    setBlueskyState("pending");
    try {
      const next = socialCtx
        ? await socialCtx.connectBluesky(handle.trim(), appPassword)
        : await socialConnect({ platform: "bluesky", identifier: handle.trim(), password: appPassword });
      setBlueskyState("connected");
      const nextHandle =
        next && typeof next === "object" && "handle" in next && typeof (next as { handle?: unknown }).handle === "string"
          ? ((next as { handle: string }).handle)
          : handle.trim();
      write(
        {
          connected: true,
          handle: nextHandle,
          followers: "",
          isDefault: true,
        },
        `Connected ${platformName}`,
      );
    } catch {
      setBlueskyState("failed");
      dispatch({ type: "ui/toast", text: "Failed to connect Bluesky — check your handle and app password" });
    } finally {
      // Never keep the app password in component state after the call.
      setAppPassword("");
    }
  };

  const disconnectBluesky = async () => {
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
    } catch {
      dispatch({ type: "ui/toast", text: "Failed to disconnect Bluesky" });
    }
  };

  const saveLocalNote = () => {
    const trimmed = handle.trim();
    if (!trimmed) {
      dispatch({ type: "ui/toast", text: "Enter a handle to save a local note" });
      return;
    }
    // Non-Bluesky platforms are NEVER marked connected — local note only, unverified.
    write(
      {
        connected: false,
        handle: trimmed,
        followers: "",
        isDefault: false,
      },
      `Saved local note for ${platformName} (unverified)`,
    );
  };

  const saveByo = () => {
    if (!endpoint.trim()) {
      dispatch({ type: "ui/toast", text: "Paste the endpoint first" });
      return;
    }
    // Local note only — never fake-connected, never persist raw token in store.
    write(
      {
        connected: false,
        handle: handle.trim() || endpoint.trim(),
        followers: "",
        isDefault: false,
        endpoint: endpoint.trim(),
        byo: true,
      },
      `Saved local note for ${platformName} (unverified)`,
    );
  };

  const clearLocalNote = () => {
    write(
      { connected: false, handle: "", followers: "", isDefault: false },
      `Cleared local note for ${platformName}`,
    );
  };

  const hasLocalNote = !isBluesky && Boolean(existing?.handle?.trim() || existing?.endpoint?.trim());

  return (
    <Modal id="socialAuthDialog" title={DIALOG_TITLES.socialAuthDialog} onClose={onClose}>
      <div className="od-stack" style={{ "--od-gap": "12px" } as CSSProperties}>
        <div className="od-row" data-testid="social-platform" style={{ gap: 10 }}>
          <PlatformMark id={platformId} size={18} />
          <div>
            <strong>{platformName} for {persona?.name ?? "Creator"}</strong>
            {!isBluesky ? (
              <div style={{ marginTop: 4 }}>
                <span className="badge-pill badge-neutral" data-testid="social-local-note-badge">
                  {LOCAL_NOTE_BADGE}
                </span>
              </div>
            ) : null}
            {isByo ? (
              <div className="section-sub" style={{ fontSize: 11.5, marginTop: 4 }}>
                Saved as a local reference only. Live connection is not yet verified for this platform.
              </div>
            ) : null}
          </div>
        </div>
        {isByo ? (
          <>
            <DialogInput id="social-endpoint" label="BYO webhook endpoint" value={endpoint} onChange={setEndpoint} />
            <DialogInput id="social-token" label="Token / channel (not persisted)" value={token} onChange={setToken} type="password" />
            <DialogNote id="social-auth-note">{LOCAL_NOTE_BADGE}. Crevv does not auto-login or verify this platform yet.</DialogNote>
          </>
        ) : (
          <>
            <DialogInput id="social-handle" label={isBluesky ? "Bluesky handle" : "Handle / Channel Name"} value={handle} onChange={setHandle} />
            <DialogNote id="social-auth-note">
              {isBluesky
                ? "Sign in explicitly with your Bluesky handle and app password."
                : `${LOCAL_NOTE_BADGE}. Saves a local handle record only — never shown as Connected.`}
            </DialogNote>
          </>
        )}
        {isBluesky ? (
          <div className="od-stack" style={{ "--od-gap": "8px" } as CSSProperties}>
            <DialogInput
              id="social-app-password"
              label="App password"
              value={appPassword}
              onChange={setAppPassword}
              type="password"
            />
          </div>
        ) : null}
        <div data-testid="social-webhook" hidden>{isByo ? endpoint : "not set"}</div>
        <div className="od-row" style={{ justifyContent: "space-between", paddingTop: 2 }}>
          {(isBluesky ? blueskyConnected : hasLocalNote) ? (
            <button
              type="button"
              className="pill-btn pill-danger pill-sm"
              data-testid="social-disconnect"
              onClick={isBluesky ? disconnectBluesky : clearLocalNote}
            >
              {isBluesky ? "Disconnect" : "Remove note"}
            </button>
          ) : (
            <span />
          )}
          {isBluesky ? (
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
          ) : (
            <button
              type="button"
              className="pill-btn pill-dark pill-sm"
              data-testid="social-connect"
              onClick={isByo ? saveByo : saveLocalNote}
            >
              Save local note
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}
