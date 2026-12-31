/**
 * socialStatus.tsx — Shared site-wide social connection state and declarative
 * platform registry client.
 *
 * Bluesky, X, and all registered live-connectable platforms are driven by `social.platforms`,
 * `social.status`, `social.connect`, and `social.disconnect`. Startup checks
 * always pass `probe: false` (zero network traffic).
 * Other platforms remain local-note-only ("Local note only · unverified").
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
import {
  socialConnect,
  socialDisconnect,
  socialPlatforms,
  socialStatus,
  type PlatformDescriptorWire,
} from "../../bridge";

export const LOCAL_NOTE_BADGE = "Local note only · unverified";

export const DEFAULT_LIVE_PLATFORM_IDS: readonly string[] = [
  "bluesky",
  "x",
  "mastodon",
  "nostr",
  "lemmy",
  "farcaster",
  "wordpress",
  "ghost",
  "devto",
  "hashnode",
  "medium",
  "tumblr",
  "telegram",
  "discord",
  "slack",
  "linkedin",
  "pinterest",
  "dribbble",
  "twitch",
  "reddit",
  "threads",
  "instagram",
  "facebook",
  "youtube",
  "tiktok",
  "soundcloud",
  "substack",
  "whatsapp_business",
  "vk",
  "spotify",
  "apple_podcasts",
];

export const LIVE_CONNECTABLE_PLATFORMS = new Set<string>(DEFAULT_LIVE_PLATFORM_IDS);

export function isPlatformLiveConnectable(platformId: string): boolean {
  return LIVE_CONNECTABLE_PLATFORMS.has(platformId);
}

export type PlatformLiveStatus = "connected" | "disconnected" | "unreachable" | "expired";
export type BlueskyLiveStatus = "connected" | "disconnected" | "unreachable";

export interface PlatformTargetOption {
  id: string;
  label: string;
}

export interface PlatformConnectionState {
  platform: string;
  status: PlatformLiveStatus;
  handle: string | null;
  accountId: string | null;
  authMode: string | null;
  instanceHost: string | null;
  targets: PlatformTargetOption[];
  charLimit: number | null;
  checkedAt: string | null;
}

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
  accounts: Record<string, PlatformConnectionState>;
  registry: PlatformDescriptorWire[];
  loading: boolean;
  error: string | null;
  probeFailed: boolean;
  refresh: () => Promise<BlueskyConnectionState>;
  refreshX: (probe?: boolean) => Promise<XConnectionState>;
  refreshPlatform: (platformId: string, probe?: boolean) => Promise<PlatformConnectionState>;
  connectBluesky: (identifier: string, password: string) => Promise<BlueskyConnectionState>;
  disconnectBluesky: () => Promise<void>;
  connectXOAuth1: (creds: {
    api_key: string;
    api_secret: string;
    access_token: string;
    access_token_secret: string;
  }) => Promise<XConnectionState>;
  setXConnection: (next: XConnectionState) => void;
  setPlatformConnection: (platformId: string, next: PlatformConnectionState) => void;
  disconnectX: () => Promise<{ disconnected: boolean; remote_deleted: boolean }>;
  disconnectPlatform: (platformId: string) => Promise<void>;
  getDescriptor: (platformId: string) => PlatformDescriptorWire | undefined;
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

export function defaultPlatformState(platform: string): PlatformConnectionState {
  return {
    platform,
    status: "disconnected",
    handle: null,
    accountId: null,
    authMode: null,
    instanceHost: null,
    targets: [],
    charLimit: null,
    checkedAt: null,
  };
}

const SocialStatusContext = createContext<SocialStatusContextValue | null>(null);

export function parsePlatformConnectionResponse(
  platformId: string,
  raw: unknown,
): PlatformConnectionState {
  const fallback = defaultPlatformState(platformId);
  if (!raw || typeof raw !== "object") return fallback;
  const platforms = (raw as { platforms?: unknown }).platforms;
  if (!Array.isArray(platforms)) return fallback;
  const entry = platforms.find(
    (p): p is Record<string, unknown> =>
      Boolean(p && typeof p === "object" && (p as Record<string, unknown>).platform === platformId),
  );
  if (!entry) return fallback;
  const rawStatus = entry.status;
  const status: PlatformLiveStatus =
    rawStatus === "connected" || rawStatus === "unreachable" || rawStatus === "expired"
      ? rawStatus
      : "disconnected";
  const accountIdRaw = entry.account_id ?? entry.did ?? entry.user_id;
  const targets = Array.isArray(entry.targets)
    ? entry.targets.filter(
        (t): t is PlatformTargetOption =>
          Boolean(t && typeof t === "object" && typeof (t as { id?: unknown }).id === "string"),
      )
    : [];
  return {
    platform: platformId,
    status,
    handle: typeof entry.handle === "string" && entry.handle.trim() ? entry.handle : null,
    accountId: typeof accountIdRaw === "string" && accountIdRaw.trim() ? accountIdRaw : null,
    authMode: typeof entry.auth_mode === "string" && entry.auth_mode.trim() ? entry.auth_mode : null,
    instanceHost:
      typeof entry.instance_host === "string" && entry.instance_host.trim()
        ? entry.instance_host
        : null,
    targets,
    charLimit: typeof entry.char_limit === "number" ? entry.char_limit : null,
    checkedAt: typeof entry.checked_at === "string" ? entry.checked_at : null,
  };
}

function parseBlueskyResponse(raw: unknown): BlueskyConnectionState {
  const state = parsePlatformConnectionResponse("bluesky", raw);
  const status: BlueskyLiveStatus =
    state.status === "connected" || state.status === "unreachable" ? state.status : "disconnected";
  return {
    status,
    handle: state.handle,
    did: state.accountId,
    checkedAt: state.checkedAt,
  };
}

export function parseXConnectionResponse(raw: unknown): XConnectionState {
  const state = parsePlatformConnectionResponse("x", raw);
  const authMode: XAuthMode | null =
    state.authMode === "oauth2" || state.authMode === "oauth1" ? state.authMode : null;
  return {
    status: state.status,
    handle: state.handle,
    userId: state.accountId,
    authMode,
    checkedAt: state.checkedAt,
  };
}

export function isPlatformLiveConnected(
  platformId: string,
  bluesky: BlueskyConnectionState,
  x: XConnectionState = DEFAULT_X,
  accounts?: Record<string, PlatformConnectionState>,
): boolean {
  if (platformId === "bluesky") return bluesky.status === "connected";
  if (platformId === "x") return x.status === "connected";
  return accounts?.[platformId]?.status === "connected";
}

export function isStudioExportMode(
  state: Pick<PlatformConnectionState, "status" | "authMode"> | undefined,
): boolean {
  return state?.status === "connected" && state.authMode === "import_only";
}

export function platformStatusBadgeLabel(
  state: Pick<PlatformConnectionState, "status" | "authMode"> | undefined,
): string {
  if (!state) return "Disconnected";
  if (state.status === "connected") {
    return state.authMode === "import_only" ? "Studio Export" : "Connected";
  }
  if (state.status === "expired") return "Expired";
  if (state.status === "unreachable") return "Unreachable";
  return "Disconnected";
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
  accounts?: Record<string, PlatformConnectionState>,
): number {
  let count = (bluesky.status === "connected" ? 1 : 0) + (x.status === "connected" ? 1 : 0);
  if (accounts) {
    for (const [id, st] of Object.entries(accounts)) {
      if (id !== "bluesky" && id !== "x" && st.status === "connected") {
        count += 1;
      }
    }
  }
  return count;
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
  const [accounts, setAccounts] = useState<Record<string, PlatformConnectionState>>({});
  const [registry, setRegistry] = useState<PlatformDescriptorWire[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [probeFailed, setProbeFailed] = useState(false);

  const setPlatformConnection = useCallback((platformId: string, next: PlatformConnectionState) => {
    setAccounts((prev) => ({ ...prev, [platformId]: next }));
    if (platformId === "bluesky") {
      setBluesky({
        status:
          next.status === "connected" || next.status === "unreachable"
            ? next.status
            : "disconnected",
        handle: next.handle,
        did: next.accountId,
        checkedAt: next.checkedAt,
      });
    } else if (platformId === "x") {
      setX({
        status: next.status,
        handle: next.handle,
        userId: next.accountId,
        authMode:
          next.authMode === "oauth2" || next.authMode === "oauth1" ? next.authMode : null,
        checkedAt: next.checkedAt,
      });
    }
  }, []);

  const refreshPlatform = useCallback(
    async (platformId: string, probe = false): Promise<PlatformConnectionState> => {
      try {
        const res = await socialStatus({ platform: platformId, probe });
        const next = parsePlatformConnectionResponse(platformId, res);
        setPlatformConnection(platformId, next);
        return next;
      } catch {
        const fallback = defaultPlatformState(platformId);
        setPlatformConnection(platformId, fallback);
        return fallback;
      }
    },
    [setPlatformConnection],
  );

  const refreshX = useCallback(
    async (probe = false): Promise<XConnectionState> => {
      try {
        const res = await socialStatus({ platform: "x", probe });
        const next = parseXConnectionResponse(res);
        setX(next);
        setAccounts((prev) => ({
          ...prev,
          x: {
            platform: "x",
            status: next.status,
            handle: next.handle,
            accountId: next.userId,
            authMode: next.authMode,
            instanceHost: null,
            targets: [],
            charLimit: null,
            checkedAt: next.checkedAt,
          },
        }));
        return next;
      } catch {
        setX(DEFAULT_X);
        return DEFAULT_X;
      }
    },
    [],
  );

  const refresh = useCallback(async (): Promise<BlueskyConnectionState> => {
    setLoading(true);
    try {
      // Load declarative platform registry from core once (keeps UI in sync).
      try {
        const reg = await socialPlatforms();
        if (Array.isArray(reg?.platforms) && reg.platforms.length > 0) {
          setRegistry(reg.platforms);
          LIVE_CONNECTABLE_PLATFORMS.clear();
          for (const p of reg.platforms) {
            LIVE_CONNECTABLE_PLATFORMS.add(p.id);
          }
        }
      } catch {
        // Keep built-in ID list if registry RPC is unavailable.
      }

      // Startup checks are strictly local-only (`probe: false`, zero network).
      const res = await socialStatus({ platform: "bluesky", probe: false });
      const next = parseBlueskyResponse(res);
      setBluesky(next);
      setAccounts((prev) => ({
        ...prev,
        bluesky: parsePlatformConnectionResponse("bluesky", res),
      }));
      setError(null);
      setProbeFailed(false);
      void refreshX(false);
      for (const pid of LIVE_CONNECTABLE_PLATFORMS) {
        if (pid !== "bluesky" && pid !== "x") {
          void refreshPlatform(pid, false);
        }
      }
      return next;
    } catch (err) {
      setBluesky(DEFAULT_BLUESKY);
      setError(
        err instanceof Error && err.message.trim()
          ? err.message
          : "Connection status could not be confirmed",
      );
      setProbeFailed(true);
      void refreshX(false);
      return DEFAULT_BLUESKY;
    } finally {
      setLoading(false);
    }
  }, [refreshPlatform, refreshX]);

  const connectBluesky = useCallback(
    async (identifier: string, password: string): Promise<BlueskyConnectionState> => {
      const res = await socialConnect({
        platform: "bluesky",
        identifier: identifier.trim(),
        password,
      });
      const next = parseBlueskyResponse(res);
      setBluesky(next);
      setAccounts((prev) => ({
        ...prev,
        bluesky: parsePlatformConnectionResponse("bluesky", res),
      }));
      setError(null);
      setProbeFailed(false);
      return next;
    },
    [],
  );

  const disconnectBluesky = useCallback(async (): Promise<void> => {
    await socialDisconnect({ platform: "bluesky" });
    setBluesky(DEFAULT_BLUESKY);
    setAccounts((prev) => ({ ...prev, bluesky: defaultPlatformState("bluesky") }));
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
      setAccounts((prev) => ({
        ...prev,
        x: parsePlatformConnectionResponse("x", res),
      }));
      return next;
    },
    [],
  );

  const setXConnection = useCallback((next: XConnectionState) => {
    setX(next);
    setAccounts((prev) => ({
      ...prev,
      x: {
        platform: "x",
        status: next.status,
        handle: next.handle,
        accountId: next.userId,
        authMode: next.authMode,
        instanceHost: null,
        targets: [],
        charLimit: null,
        checkedAt: next.checkedAt,
      },
    }));
  }, []);

  const disconnectX = useCallback(async (): Promise<{
    disconnected: boolean;
    remote_deleted: boolean;
  }> => {
    const raw = (await socialDisconnect({ platform: "x" })) as
      | { disconnected?: boolean; remote_deleted?: boolean }
      | undefined;
    setX(DEFAULT_X);
    setAccounts((prev) => ({ ...prev, x: defaultPlatformState("x") }));
    return {
      disconnected: raw?.disconnected !== false,
      remote_deleted: Boolean(raw?.remote_deleted),
    };
  }, []);

  const disconnectPlatform = useCallback(async (platformId: string): Promise<void> => {
    await socialDisconnect({ platform: platformId });
    setPlatformConnection(platformId, defaultPlatformState(platformId));
  }, [setPlatformConnection]);

  const getDescriptor = useCallback(
    (platformId: string) => registry.find((p) => p.id === platformId),
    [registry],
  );

  useEffect(() => {
    if (!autoLoad) return;
    void refresh();
  }, [autoLoad, refresh]);

  const value = useMemo(
    () => ({
      bluesky,
      x,
      accounts,
      registry,
      loading,
      error,
      probeFailed,
      refresh,
      refreshX,
      refreshPlatform,
      connectBluesky,
      disconnectBluesky,
      connectXOAuth1,
      setXConnection,
      setPlatformConnection,
      disconnectX,
      disconnectPlatform,
      getDescriptor,
    }),
    [
      bluesky,
      x,
      accounts,
      registry,
      loading,
      error,
      probeFailed,
      refresh,
      refreshX,
      refreshPlatform,
      connectBluesky,
      disconnectBluesky,
      connectXOAuth1,
      setXConnection,
      setPlatformConnection,
      disconnectX,
      disconnectPlatform,
      getDescriptor,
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
