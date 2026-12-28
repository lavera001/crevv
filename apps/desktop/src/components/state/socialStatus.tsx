/**
 * socialStatus.tsx — Shared site-wide social connection state.
 *
 * Only Bluesky uses real `social.status` / `social.connect` / `social.disconnect`.
 * Non-Bluesky platforms can store a local handle record ONLY, which must always
 * be labeled neutrally ("Local note only · unverified") and never counted as connected.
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

export const LIVE_CONNECTABLE_PLATFORMS = new Set(["bluesky"]);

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

export interface SocialStatusContextValue {
  bluesky: BlueskyConnectionState;
  loading: boolean;
  error: string | null;
  probeFailed: boolean;
  refresh: () => Promise<BlueskyConnectionState>;
  connectBluesky: (identifier: string, password: string) => Promise<BlueskyConnectionState>;
  disconnectBluesky: () => Promise<void>;
}

const DEFAULT_BLUESKY: BlueskyConnectionState = {
  status: "disconnected",
  handle: null,
  did: null,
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

export function isPlatformLiveConnected(
  platformId: string,
  bluesky: BlueskyConnectionState,
): boolean {
  return platformId === "bluesky" && bluesky.status === "connected";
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
  if (platformId === "bluesky" || !account) return false;
  return Boolean(
    account.localNoteOnly ||
      (account.handle && account.handle.trim().length > 0) ||
      (account.endpoint && account.endpoint.trim().length > 0),
  );
}

export function countLiveConnectedChannels(bluesky: BlueskyConnectionState): number {
  return bluesky.status === "connected" ? 1 : 0;
}

export function SocialStatusProvider({
  children,
  autoLoad = true,
}: {
  children: ReactNode;
  autoLoad?: boolean;
}) {
  const [bluesky, setBluesky] = useState<BlueskyConnectionState>(DEFAULT_BLUESKY);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [probeFailed, setProbeFailed] = useState(false);

  const refresh = useCallback(async (): Promise<BlueskyConnectionState> => {
    setLoading(true);
    try {
      const res = await socialStatus();
      const next = parseBlueskyResponse(res);
      setBluesky(next);
      setError(null);
      setProbeFailed(false);
      return next;
    } catch (err) {
      setBluesky(DEFAULT_BLUESKY);
      setError(err instanceof Error && err.message.trim() ? err.message : "Connection status could not be confirmed");
      setProbeFailed(true);
      return DEFAULT_BLUESKY;
    } finally {
      setLoading(false);
    }
  }, []);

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

  useEffect(() => {
    if (!autoLoad) return;
    void refresh();
  }, [autoLoad, refresh]);

  const value = useMemo(
    () => ({ bluesky, loading, error, probeFailed, refresh, connectBluesky, disconnectBluesky }),
    [bluesky, loading, error, probeFailed, refresh, connectBluesky, disconnectBluesky],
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
