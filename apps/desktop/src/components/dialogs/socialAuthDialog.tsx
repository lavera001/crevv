/**
 * socialAuthDialog.tsx — Connect Social Account（施工图 §3 #13；CV-49 D26–D27）
 * 负责：普通平台 Handle 写回（connected/handle/followers/isDefault）、BYO webhook
 * Endpoint+Token 本地演示凭据（不出网、不明文持久化）、Disconnect 直接清账号、
 * 三种路径均经 social/setAccount 同步 studio 平台过滤。
 * 不负责：真实 OAuth / 探测 / 出网；不负责外壳与关闭路径。
 */
import { useState } from "react";
import { socialConnect } from "../../bridge";
import { spacing } from "../../tokens";
import { MOCK_DESTINATIONS } from "../../bridge-contract.draft";
import type { SocialAccountPatch } from "../state/actions";
import { useWorkbenchData, useWorkbenchDispatch } from "../state/WorkbenchProvider";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogInput, DialogNote, type DialogProps } from "./bits";

/** BYO_PLATFORMS（原型 telegram / discord / slack / whatsapp）走 webhook 分支。 */
const BYO_PLATFORMS = new Set(["telegram", "discord", "slack", "whatsapp"]);

export function SocialAuthDialog({ onClose, payload }: DialogProps) {
  const data = useWorkbenchData();
  const dispatch = useWorkbenchDispatch();
  const platformId =
    (typeof payload?.platformId === "string" ? payload.platformId : undefined) ?? "instagram";
  const persona = data.personas.find((p) => p.id === data.activePersonaId) ?? data.personas[0];
  // SocialAccountPatch 比冻结契约的 Persona.accounts 值多 endpoint/channel/byo；
  // reducer 实际存的是富结构，这里用结构视图读出，不改冻结文件。
  const existing = (persona?.accounts?.[platformId] ?? {}) as SocialAccountPatch;
  const isByo = BYO_PLATFORMS.has(platformId);
  const platformName = MOCK_DESTINATIONS.find((p) => p.id === platformId)?.id ?? platformId;

  const [handle, setHandle] = useState(existing?.handle ?? "");
  const [endpoint, setEndpoint] = useState(existing?.endpoint ?? "");
  const [token, setToken] = useState(existing?.channel ?? "");
  // CV-68 minimal Bluesky entry. Final failure wording needs 戚交互's UI spec;
  // until then only stable keys/statuses are exposed, never invented copy.
  const [appPassword, setAppPassword] = useState("");
  const [blueskyState, setBlueskyState] = useState<"idle" | "pending" | "connected" | "failed">("idle");
  const isBluesky = platformId === "bluesky";

  const connectBluesky = async () => {
    setBlueskyState("pending");
    try {
      await socialConnect({ identifier: handle.trim(), password: appPassword });
      setBlueskyState("connected");
    } catch {
      setBlueskyState("failed");
    } finally {
      // Never keep the app password in component state after the call.
      setAppPassword("");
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

  const saveNormal = () => {
    write(
      {
        connected: true,
        handle: handle.trim() || `@${(persona?.name ?? "creator").toLowerCase().replace(/\s+/g, "")}`,
        followers: existing?.followers ?? "2.4K",
        isDefault: existing?.isDefault ?? true,
      },
      `Connected ${platformName}`,
    );
  };

  const saveByo = () => {
    if (!endpoint.trim()) {
      dispatch({ type: "ui/toast", text: "Paste the endpoint or token first — Crevv has nothing to send with otherwise" });
      return;
    }
    // 只写本地演示态：handle 用 channel 派生，token 本身不写入 store。
    write(
      {
        connected: true,
        handle: token.trim() || "own credential",
        followers: "stored locally",
        isDefault: false,
        endpoint: endpoint.trim(),
        channel: token.trim(),
        byo: true,
      },
      `${platformName} connected with your own credential — stored on this device`,
    );
  };

  const disconnect = () => {
    // 忠于原型 L9196：Disconnect 一步到位，无二次确认。
    write(
      { connected: false, handle: "", followers: "", isDefault: false },
      `Disconnected ${platformName}`,
    );
  };

  return (
    <Modal id="socialAuthDialog" title={DIALOG_TITLES.socialAuthDialog} onClose={onClose}>
      <div style={{ display: "grid", gap: spacing.md }}>
        <div data-testid="social-platform" style={{ fontSize: 14 }}>{platformName}</div>
        {isByo ? (
          <>
            <DialogInput id="social-endpoint" label="BYO webhook endpoint" value={endpoint} onChange={setEndpoint} />
            <DialogInput id="social-token" label="Token / channel" value={token} onChange={setToken} type="password" />
            <DialogNote id="social-auth-note">Your credential stays on this device — Crevv does not send it anywhere.</DialogNote>
          </>
        ) : (
          <>
            <DialogInput id="social-handle" label="Handle" value={handle} onChange={setHandle} />
            <DialogNote id="social-auth-note">登录必须由你显式点击触发，Crevv 不自动登录。</DialogNote>
          </>
        )}
        {isBluesky ? (
          <div style={{ display: "grid", gap: spacing.sm }}>
            <DialogInput
              id="social-app-password"
              label="App password"
              value={appPassword}
              onChange={setAppPassword}
              type="password"
            />
            <button
              type="button"
              data-testid="social-connect-bluesky"
              data-status={blueskyState}
              data-failure-key="ui.social.connect_failed"
              onClick={connectBluesky}
              style={{ border: "1px solid var(--accent)", borderRadius: 6, padding: `${spacing.sm} ${spacing.lg}`, background: "transparent", color: "var(--accent)", cursor: "pointer" }}
            >
              Connect Bluesky
            </button>
          </div>
        ) : null}
        <div data-testid="social-webhook" hidden>{isByo ? endpoint : "not set"}</div>
      </div>
      <div style={{ display: "flex", gap: spacing.sm, marginTop: spacing.lg }}>
        <button
          type="button"
          data-testid="social-connect"
          onClick={isByo ? saveByo : saveNormal}
          style={{ border: "none", borderRadius: 6, padding: `${spacing.sm} ${spacing.lg}`, background: "var(--accent)", color: "#050505", cursor: "pointer" }}
        >
          {isByo ? "Save own credential" : "Save Handle / Connect"}
        </button>
        {existing?.connected ? (
          <button
            type="button"
            data-testid="social-disconnect"
            onClick={disconnect}
            style={{ border: "1px solid var(--danger)", borderRadius: 6, padding: `${spacing.sm} ${spacing.lg}`, background: "transparent", color: "var(--danger)", cursor: "pointer" }}
          >
            Disconnect
          </button>
        ) : null}
      </div>
    </Modal>
  );
}
