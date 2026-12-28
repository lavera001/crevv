// Shared draft sync store backed by `draft.*` RPCs.
// Core's `drafts/drafts.json` is the sole source of truth for draft text & status.

import { useCallback, useEffect, useState } from "react";
import {
  BridgeCallError,
  draftCreate,
  draftDelete,
  draftList,
  draftRead,
  draftSave,
  type DraftRecordWire,
} from "../bridge";

export type SyncedDraftEntry = {
  record: DraftRecordWire;
  generating: boolean;
};

type Listener = () => void;
type DeleteListener = (draftId: string) => void;

const drafts = new Map<string, SyncedDraftEntry>();
const deletedIds = new Set<string>();
const listeners = new Set<Listener>();
const deleteListeners = new Set<DeleteListener>();
const resetListeners = new Set<Listener>();
let listVersion = 0;

function emit(): void {
  listeners.forEach((fn) => fn());
}

/** Production cache clear used after workspace import or reset reload. */
export function clearDraftSyncCache(): void {
  drafts.clear();
  deletedIds.clear();
  listVersion += 1;
  resetListeners.forEach((fn) => fn());
  emit();
}

export function useDraftSyncReset(callback: () => void): void {
  useEffect(() => {
    resetListeners.add(callback);
    return () => {
      resetListeners.delete(callback);
    };
  }, [callback]);
}

export function resetDraftSyncForTests(): void {
  drafts.clear();
  deletedIds.clear();
  listVersion = 0;
  emit();
}

export function defaultTitleFromText(text: string, fallback = "Untitled draft"): string {
  const firstLine = text
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean);
  return (firstLine ?? fallback).slice(0, 60);
}

export function isDraftConflictError(err: unknown): boolean {
  if (err instanceof BridgeCallError) {
    const data = err.data as { kind?: unknown; code?: unknown } | undefined;
    if (data?.kind === "conflict" || data?.code === "updated_at_mismatch") return true;
    if (err.rawMessage?.includes("updatedAt")) return true;
  }
  return err instanceof Error && err.message.includes("updatedAt");
}

export function isDraftNotFoundError(err: unknown): boolean {
  if (err instanceof BridgeCallError) {
    return err.code === -32001 || (err.rawMessage?.includes("Draft not found") ?? false);
  }
  return err instanceof Error && err.message.includes("Draft not found");
}

export function getSyncedDraft(draftId: string | undefined): SyncedDraftEntry | undefined {
  if (!draftId) return undefined;
  return drafts.get(draftId);
}

export function setDraftGenerating(draftId: string | undefined, generating: boolean): void {
  if (!draftId) return;
  const existing = drafts.get(draftId);
  if (existing) {
    drafts.set(draftId, { ...existing, generating });
  } else if (generating) {
    const now = new Date().toISOString();
    drafts.set(draftId, {
      record: {
        draft_id: draftId,
        one_liner: "",
        engine: "cli",
        engine_id: "",
        status: "running",
        text: "",
        created_at: now,
        updated_at: now,
      },
      generating: true,
    });
  }
  emit();
}

function storeRecord(record: DraftRecordWire, generating = false): DraftRecordWire {
  deletedIds.delete(record.draft_id);
  drafts.set(record.draft_id, { record, generating });
  listVersion += 1;
  emit();
  return record;
}

export async function readSyncedDraft(draftId: string): Promise<DraftRecordWire> {
  try {
    const record = await draftRead({ draft_id: draftId });
    if (!record || typeof record.draft_id !== "string" || typeof record.text !== "string") {
      throw new Error("Invalid draft data format");
    }
    const prev = drafts.get(draftId);
    const stillGenerating = prev?.generating && (record.status === "running" || record.status === "queued");
    return storeRecord(record, Boolean(stillGenerating));
  } catch (err) {
    if (isDraftNotFoundError(err)) {
      markDraftDeleted(draftId);
    }
    throw err;
  }
}

export async function createSyncedDraft(params: {
  text?: string;
  persona?: string;
  one_liner?: string;
}): Promise<DraftRecordWire> {
  const record = await draftCreate(params);
  return storeRecord(record, false);
}

export async function saveSyncedDraft(params: {
  draft_id: string;
  text: string;
  updated_at?: string;
}): Promise<DraftRecordWire> {
  const record = await draftSave(params);
  return storeRecord(record, false);
}

export async function overwriteSyncedDraft(draftId: string, text: string): Promise<DraftRecordWire> {
  const latest = await draftRead({ draft_id: draftId });
  return saveSyncedDraft({ draft_id: draftId, text, updated_at: latest.updated_at });
}

export async function deleteSyncedDraft(draftId: string): Promise<void> {
  await draftDelete({ draft_id: draftId });
  markDraftDeleted(draftId);
}

export function markDraftDeleted(draftId: string): void {
  if (!draftId) return;
  drafts.delete(draftId);
  deletedIds.add(draftId);
  listVersion += 1;
  deleteListeners.forEach((fn) => fn(draftId));
  emit();
}

export async function listAllDrafts(): Promise<DraftRecordWire[]> {
  const all: DraftRecordWire[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 20; i += 1) {
    const page = await draftList(cursor ? { cursor } : undefined);
    const rows = Array.isArray(page?.drafts) ? page.drafts : [];
    all.push(...rows);
    if (!page?.next_cursor || rows.length === 0) break;
    cursor = page.next_cursor;
  }
  return all;
}

export function useDraftDeletion(callback: (draftId: string) => void): void {
  useEffect(() => {
    deleteListeners.add(callback);
    return () => {
      deleteListeners.delete(callback);
    };
  }, [callback]);
}

export function useSyncedDraft(draftId?: string): {
  record: DraftRecordWire | null;
  generating: boolean;
  deleted: boolean;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<DraftRecordWire | null>;
} {
  const [tick, setTick] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onChange = () => setTick((n) => n + 1);
    listeners.add(onChange);
    return () => {
      listeners.delete(onChange);
    };
  }, []);

  const refresh = useCallback(async (): Promise<DraftRecordWire | null> => {
    if (!draftId) return null;
    setLoading(true);
    setError(null);
    try {
      return await readSyncedDraft(draftId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to read draft");
      return null;
    } finally {
      setLoading(false);
    }
  }, [draftId]);

  useEffect(() => {
    if (!draftId) return;
    const entry = drafts.get(draftId);
    if (!entry?.generating) {
      void refresh();
    }
    const onFocus = () => {
      const current = drafts.get(draftId);
      if (!current?.generating) void refresh();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
    };
  }, [draftId, refresh]);

  void tick;
  const entry = draftId ? drafts.get(draftId) : undefined;
  return {
    record: entry?.record ?? null,
    generating: Boolean(entry?.generating),
    deleted: Boolean(draftId && deletedIds.has(draftId)),
    loading,
    error,
    refresh,
  };
}

export function useDraftList(): {
  drafts: DraftRecordWire[];
  loading: boolean;
  error: string | null;
  refresh: () => Promise<DraftRecordWire[]>;
} {
  const [rows, setRows] = useState<DraftRecordWire[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(listVersion);

  useEffect(() => {
    const onChange = () => setVersion(listVersion);
    listeners.add(onChange);
    return () => {
      listeners.delete(onChange);
    };
  }, []);

  const refresh = useCallback(async (): Promise<DraftRecordWire[]> => {
    setLoading(true);
    setError(null);
    try {
      const all = await listAllDrafts();
      setRows(all);
      return all;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to load draft list");
      return [];
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh, version]);

  return { drafts: rows, loading, error, refresh };
}
