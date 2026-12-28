// Shared engine list loader backed by `engine.list`.
// Views subscribe here and Settings calls `notifyEnginesChanged()` on save/delete.

import { useCallback, useEffect, useState } from "react";
import { engineList, type EngineListRow } from "../bridge";

type Listener = () => void;

const listeners = new Set<Listener>();
let cachedEngines: EngineListRow[] = [];
let hasLoaded = false;
let inflight: Promise<EngineListRow[]> | null = null;

function emit(): void {
  listeners.forEach((listener) => listener());
}

export function resetEnginesCacheForTests(): void {
  cachedEngines = [];
  hasLoaded = false;
  inflight = null;
}

export function notifyEnginesChanged(): void {
  hasLoaded = false;
  void loadEngines().catch(() => {
    // Listeners already handle empty/error states.
  });
}

export async function loadEngines(): Promise<EngineListRow[]> {
  if (inflight) return inflight;
  inflight = engineList()
    .then((res) => {
      const rows = Array.isArray(res?.engines)
        ? res.engines.filter((row): row is EngineListRow => Boolean(row && row.engine_id))
        : [];
      cachedEngines = rows;
      hasLoaded = true;
      emit();
      return rows;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

export function selectActiveEngine(
  engines: EngineListRow[],
  savedEngineId?: string,
): EngineListRow | null {
  if (!engines.length) return null;
  if (savedEngineId) {
    const exact = engines.find((e) => e.engine_id === savedEngineId);
    if (exact) return exact;
  }
  return engines[0] ?? null;
}

export function engineKindLabel(engine: EngineListRow): "CLI" | "API" {
  return engine.kind === "api" ? "API" : "CLI";
}

export function useAvailableEngines(): {
  engines: EngineListRow[];
  loading: boolean;
  error: string | null;
  refresh: () => Promise<EngineListRow[]>;
} {
  const [engines, setEngines] = useState<EngineListRow[]>(() => cachedEngines);
  const [loading, setLoading] = useState<boolean>(() => !hasLoaded);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async (): Promise<EngineListRow[]> => {
    setLoading(true);
    setError(null);
    try {
      const rows = await loadEngines();
      setEngines(rows);
      return rows;
    } catch (err) {
      setEngines([]);
      setError(err instanceof Error ? err.message : "Unable to load engine list");
      return [];
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    const onChange = () => {
      if (!active) return;
      setEngines(cachedEngines);
      if (!hasLoaded) {
        void refresh();
      }
    };
    listeners.add(onChange);
    void refresh();
    return () => {
      active = false;
      listeners.delete(onChange);
    };
  }, [refresh]);

  return { engines, loading, error, refresh };
}
