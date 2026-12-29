/**
 * socialStatus.tsx — Shared site-wide social connection state.
 *
 * Bluesky and X use real `social.status` / `social.connect` / `social.disconnect`.
 * Startup X status is local-only (`probe: false`, zero network).
 * All other platforms can store a local handle record ONLY, labeled neutrally
 * ("Local note only · unverified") and never counted as connected.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { socialConnect, socialDisconnect, socialStatus } from "../../bridge";

export const LOCAL_NOTE_BADGE = "Local note only · unverified";
export const LOCAL_NOTE_BADGE_ZH = "Local record only · unverified";

export const LIVE_CONNECTABLE_PLATFORMS = new Set(["bluesky", "x"]);

export function isPlatformLiveConnectable(platformId: string): boolean {
  return LIVE_CONNECTABLE_PLATFORMS.has(platformId);
}

export type BlueskyLiveStatus = "connected" | "disconnected" | "unreachable";

export interface BlueskyConnectionState {
  status: BlueskyLiveStatus;
  handle: string | null;
  did: string | null;
  checkedAt: string | null;
}

export type XLiveStatus = "connected" | "disconnected" | "unreachable" | "expired";
export type XAuthMode = "oauth2" | "oauth1";

export interface XConnectionState {
  status: XLiveStatus;
  handle: string | null;
  userId: string | null;
  authMode: XAuthMode | null;
  checkedAt: string | null;
}

export interface SocialStatusContextValue {
  bluesky: BlueskyConnectionState;
  x: XConnectionState;
  loading: boolean;
  error: string | null;
  probeFailed: boolean;
  refresh: () => Promise<BlueskyConnectionState>;
  refreshX: (probe?: boolean) => Promise<XConnectionState>;
  connectBluesky: (identifier: string, password: string) => Promise<BlueskyConnectionState>;
  disconnectBluesky: () => Promise<void>;
  connectXOAuth1: (creds: {
    api_key: string;
    api_secret: string;
    access_token: string;
    access_token_secret: string;
  }) => Promise<XConnectionState>;
  setXConnection: (next: XConnectionState) => void;
  disconnectX: () => Promise<{ disconnected: boolean; remote_deleted: boolean }>;
}

const DEFAULT_BLUESKY: BlueskyConnectionState = {
  status: "disconnected",
  handle: null,
  did: null,
  checkedAt: null,
};

const DEFAULT_X: XConnectionState = {
  status: "disconnected",
  handle: null,
  userId: null,
  authMode: null,
  checkedAt: null,
};

const SocialStatusContext = createContext<SocialStatusContextValue | null>(null);

function parseBlueskyResponse(raw: unknown): BlueskyConnectionState {
  if (!raw || typeof raw !== "object") return DEFAULT_BLUESKY;
  const platforms = (raw as { platforms?: unknown }).platforms;
  if (!Array.isArray(platforms)) return DEFAULT_BLUESKY;
  const entry = platforms.find(
    (p): p is Record<string, unknown> =>
      Boolean(p && typeof p === "object" && (p as Record<string, unknown>).platform === "bluesky"),
  );
  if (!entry) return DEFAULT_BLUESKY;
  const rawStatus = entry.status;
  const status: BlueskyLiveStatus =
    rawStatus === "connected" || rawStatus === "unreachable" ? rawStatus : "disconnected";
  return {
    status,
    handle: typeof entry.handle === "string" && entry.handle.trim() ? entry.handle : null,
    did: typeof entry.did === "string" && entry.did.trim() ? entry.did : null,
    checkedAt: typeof entry.checked_at === "string" ? entry.checked_at : null,
  };
}

export function parseXConnectionResponse(raw: unknown): XConnectionState {
  if (!raw || typeof raw !== "object") return DEFAULT_X;
  const platforms = (raw as { platforms?: unknown }).platforms;
  if (!Array.isArray(platforms)) return DEFAULT_X;
  const entry = platforms.find(
    (p): p is Record<string, unknown> =>
      Boolean(p && typeof p === "object" && (p as Record<string, unknown>).platform === "x"),
  );
  if (!entry) return DEFAULT_X;
  const rawStatus = entry.status;
  const status: XLiveStatus =
    rawStatus === "connected" || rawStatus === "unreachable" || rawStatus === "expired"
      ? rawStatus
      : "disconnected";
  const authMode: XAuthMode | null =
    entry.auth_mode === "oauth2" || entry.auth_mode === "oauth1" ? entry.auth_mode : null;
  return {
    status,
    handle: typeof entry.handle === "string" && entry.handle.trim() ? entry.handle : null,
    userId: typeof entry.user_id === "string" && entry.user_id.trim() ? entry.user_id : null,
    authMode,
    checkedAt: typeof entry.checked_at === "string" ? entry.checked_at : null,
  };
}

export function isPlatformLiveConnected(
  platformId: string,
  bluesky: BlueskyConnectionState,
  x: XConnectionState = DEFAULT_X,
): boolean {
  if (platformId === "bluesky") return bluesky.status === "connected";
  if (platformId === "x") return x.status === "connected";
  return false;
}

export interface LocalAccountLike {
  connected?: boolean;
  handle?: string;
  followers?: string;
  endpoint?: string;
  localNoteOnly?: boolean;
}

export function isLocalNoteSaved(
  platformId: string,
  account: LocalAccountLike | undefined,
): boolean {
  if (isPlatformLiveConnectable(platformId) || !account) return false;
  return Boolean(
    account.localNoteOnly ||
      (account.handle && account.handle.trim().length > 0) ||
      (account.endpoint && account.endpoint.trim().length > 0),
  );
}

export function countLiveConnectedChannels(
  bluesky: BlueskyConnectionState,
  x: XConnectionState = DEFAULT_X,
): number {
  return (bluesky.status === "connected" ? 1 : 0) + (x.status === "connected" ? 1 : 0);
}

export function SocialStatusProvider({
  children,
  autoLoad = true,
}: {
  children: ReactNode;
  autoLoad?: boolean;
}) {
  const [bluesky, setBluesky] = useState<BlueskyConnectionState>(DEFAULT_BLUESKY);
  const [x, setX] = useState<XConnectionState>(DEFAULT_X);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [probeFailed, setProbeFailed] = useState(false);

  const refreshX = useCallback(async (probe = false): Promise<XConnectionState> => {
    try {
      const res = await socialStatus({ platform: "x", probe });
      const next = parseXConnectionResponse(res);
      setX(next);
      return next;
    } catch {
      setX(DEFAULT_X);
      return DEFAULT_X;
    }
  }, []);

  const refresh = useCallback(async (): Promise<BlueskyConnectionState> => {
    setLoading(true);
    try {
      const res = await socialStatus();
      const next = parseBlueskyResponse(res);
      setBluesky(next);
      setError(null);
      setProbeFailed(false);
      // Startup X check is strictly local-only (zero network, no X API quota usage).
      void refreshX(false);
      return next;
    } catch (err) {
      setBluesky(DEFAULT_BLUESKY);
      setError(err instanceof Error && err.message.trim() ? err.message : "Connection status could not be confirmed");
      setProbeFailed(true);
      void refreshX(false);
      return DEFAULT_BLUESKY;
    } finally {
      setLoading(false);
    }
  }, [refreshX]);

  const connectBluesky = useCallback(
    async (identifier: string, password: string): Promise<BlueskyConnectionState> => {
      const res = await socialConnect({
        platform: "bluesky",
        identifier: identifier.trim(),
        password,
      });
      const next = parseBlueskyResponse(res);
      setBluesky(next);
      setError(null);
      setProbeFailed(false);
      return next;
    },
    [],
  );

  const disconnectBluesky = useCallback(async (): Promise<void> => {
    await socialDisconnect({ platform: "bluesky" });
    setBluesky(DEFAULT_BLUESKY);
    setError(null);
    setProbeFailed(false);
  }, []);

  const connectXOAuth1 = useCallback(
    async (creds: {
      api_key: string;
      api_secret: string;
      access_token: string;
      access_token_secret: string;
    }): Promise<XConnectionState> => {
      const res = await socialConnect({
        platform: "x",
        auth_mode: "oauth1",
        api_key: creds.api_key.trim(),
        api_secret: creds.api_secret.trim(),
        access_token: creds.access_token.trim(),
        access_token_secret: creds.access_token_secret.trim(),
      });
      const next = parseXConnectionResponse(res);
      setX(next);
      return next;
    },
    [],
  );

  const setXConnection = useCallback((next: XConnectionState) => {
    setX(next);
  }, []);

  const disconnectX = useCallback(async (): Promise<{ disconnected: boolean; remote_deleted: boolean }> => {
    const raw = (await socialDisconnect({ platform: "x" })) as
      | { disconnected?: boolean; remote_deleted?: boolean }
      | undefined;
    setX(DEFAULT_X);
    return {
      disconnected: raw?.disconnected !== false,
      remote_deleted: Boolean(raw?.remote_deleted),
    };
  }, []);

  useEffect(() => {
    if (!autoLoad) return;
    void refresh();
  }, [autoLoad, refresh]);

  const value = useMemo(
    () => ({
      bluesky,
      x,
      loading,
      error,
      probeFailed,
      refresh,
      refreshX,
      connectBluesky,
      disconnectBluesky,
      connectXOAuth1,
      setXConnection,
      disconnectX,
    }),
    [
      bluesky,
      x,
      loading,
      error,
      probeFailed,
      refresh,
      refreshX,
      connectBluesky,
      disconnectBluesky,
      connectXOAuth1,
      setXConnection,
      disconnectX,
    ],
  );

  return (
    <SocialStatusContext.Provider value={value}>{children}</SocialStatusContext.Provider>
  );
}

export function useSocialStatusOptional(): SocialStatusContextValue | null {
  return useContext(SocialStatusContext);
}

export function useBlueskyState(): BlueskyConnectionState {
  return useContext(SocialStatusContext)?.bluesky ?? DEFAULT_BLUESKY;
}

export function useXState(): XConnectionState {
  return useContext(SocialStatusContext)?.x ?? DEFAULT_X;
}
