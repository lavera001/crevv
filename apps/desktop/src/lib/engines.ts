// Shared engine list loader backed by `engine.list`.
// Views subscribe here and Settings calls `notifyEnginesChanged()` on save/delete.

import { useCallback, useEffect, useState } from "react";
import { engineCliModels, engineList, type EngineListRow } from "../bridge";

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
  const activeCli = engines.find((e) => e.kind === "cli" && e.active);
  if (activeCli) return activeCli;
  return null;
}

export function selectActiveCliEngine(engines: EngineListRow[]): EngineListRow | null {
  const clis = engines.filter((e) => e.kind === "cli");
  return clis.find((e) => e.active) ?? clis[0] ?? null;
}

function isLocallyRunnable(engine: EngineListRow): boolean {
  if (engine.kind === "cli") return engine.installed === true;
  return engine.keyless === true || engine.key_configured === true;
}

/**
 * Resolve a saved engine reference (exact engine_id, cli_id, CLI alias such as
 * "agy", display name such as "Antigravity CLI", or legacy "Local") against
 * the single live `useAvailableEngines()` list. Returns null if truly unknown.
 */
export function resolveEngineReference(
  ref: string | null | undefined,
  engines: EngineListRow[],
  activeEngineId?: string,
): EngineListRow | null {
  const trimmed = String(ref ?? "").trim();
  if (!trimmed || !engines.length) return null;

  // 1. Exact engine_id
  const exact = engines.find((e) => e.engine_id === trimmed);
  if (exact) return exact;

  const lower = trimmed.toLowerCase();

  // 2. Case-insensitive engine_id / cli_id / cli- prefix stripped
  const byId = engines.find((e) => {
    const eid = e.engine_id.toLowerCase();
    const stripped = eid.startsWith("cli-") ? eid.slice(4) : eid;
    const cid = e.cli_id?.trim().toLowerCase();
    return eid === lower || stripped === lower || (Boolean(cid) && cid === lower);
  });
  if (byId) return byId;

  // 3. CLI_DISPLAY_NAMES alias lookup (e.g. "agy" or "agy cli" -> "Antigravity")
  const baseLower = lower.replace(/\s+cli$/, "").trim();
  const aliasDisplay = CLI_DISPLAY_NAMES[lower] ?? CLI_DISPLAY_NAMES[baseLower];
  if (aliasDisplay) {
    const aliasLower = aliasDisplay.toLowerCase();
    const byAlias = engines.find((e) => engineDisplayName(e).toLowerCase() === aliasLower);
    if (byAlias) return byAlias;
  }

  // 4. Display name / trailing " CLI" suffix
  const byName = engines.find((e) => {
    const disp = engineDisplayName(e).toLowerCase();
    return disp === lower || `${disp} cli` === lower || (Boolean(baseLower) && disp === baseLower);
  });
  if (byName) return byName;

  // 5. Legacy "local" prefers runnable / keyless engines
  if (lower === "local") {
    const active = selectActiveEngine(engines, activeEngineId);
    if (active && isLocallyRunnable(active)) return active;
    const keyless = engines.find((e) => e.kind === "api" && e.keyless === true);
    if (keyless) return keyless;
    const activeCli = engines.find((e) => e.kind === "cli" && e.active === true && e.installed !== false);
    if (activeCli) return activeCli;
    const anyCli = engines.find((e) => e.kind === "cli" && e.installed !== false);
    if (anyCli) return anyCli;
    if (active) return active;
  }

  return null;
}

export const ENGINE_MODE_HINT =
  "One engine per generation: uses either the selected Local CLI or one saved API engine, never both. Choosing an API engine keeps your Active CLI selected.";

export function engineKindLabel(engine: EngineListRow): "CLI" | "API" {
  return engine.kind === "api" ? "API" : "CLI";
}

/// CV-129: the three key modes, in plain language. A CLI either uses its
/// own sign-in, or an explicitly set per-CLI key; a BYOK API engine is a
/// separate engine and its key is never passed to a CLI.
export function cliKeyModeLabel(
  engine: Partial<EngineListRow> | null | undefined,
): string {
  if (!engine?.key_configured) return "Uses this CLI's own sign-in";
  const mask = engine.cli_key_mask ? ` ${engine.cli_key_mask}` : "";
  const env = engine.cli_key_env ? ` via ${engine.cli_key_env}` : "";
  if (engine.key_locked === true) return `Per-CLI key saved${mask}${env} · Unlock required`;
  if (engine.key_locked === false) return `Per-CLI key saved${mask}${env} · Unlocked`;
  return `Per-CLI key saved${mask}${env}`;
}

export function apiKeyStatusLabel(engine: Partial<EngineListRow> | null | undefined): string {
  if (engine?.keyless) return "No key needed · Local";
  if (!engine?.key_configured) return "No key configured";
  if (engine.key_locked === true) return "Key saved · Unlock required";
  if (engine.key_locked === false) return "Key saved · Unlocked";
  return "Key saved";
}

const CLI_DISPLAY_NAMES: Record<string, string> = {
  antigravity: "Antigravity",
  agy: "Antigravity",
  claude: "Claude Code",
  codex: "Codex CLI",
  devin: "Devin for Terminal",
  opencode: "OpenCode",
  "opencode-cli": "OpenCode",
  hermes: "Hermes",
  trae: "Trae CLI",
  traecli: "Trae CLI",
  grok: "Grok Build",
  kimi: "Kimi CLI",
  "cursor-agent": "Cursor Agent",
  qwen: "Qwen Code",
  qodercli: "Qoder CLI",
  copilot: "GitHub Copilot CLI",
  "gh-copilot": "GitHub Copilot CLI",
  pi: "Pi",
  "kiro-cli": "Kiro CLI",
  kilo: "Kilo",
  "vibe-acp": "Mistral Vibe CLI",
  deepseek: "DeepSeek TUI",
  aider: "Aider",
  reasonix: "DeepSeek Reasonix",
  amp: "Amp",
  dsh: "DeepSeek Harness",
  codebuddy: "Codebuddy Code",
  mimo: "MiMo Code",
  atomcode: "AtomCode CLI",
};

function commandBaseName(raw: string): string {
  const parts = raw.split(/[\\/]/);
  return (parts[parts.length - 1] ?? raw).trim();
}

function looksLikePath(raw: string): boolean {
  return raw.includes("/") || raw.includes("\\");
}

/**
 * Return a clean display name for any engine row. Legacy CLI entries whose
 * `name` is an absolute path resolve via catalog id or basename so local
 * filesystem paths are never rendered in selectors or chat UI.
 */
export function engineDisplayName(
  engine: Partial<EngineListRow> | null | undefined,
  fallback = "No engine",
): string {
  if (!engine) return fallback;
  if (engine.kind === "api") {
    if (engine.keyless && (engine.engine_id === "ollama-local" || engine.name?.trim() === "Ollama (Local)")) {
      return "Ollama (Local)";
    }
    return engine.name?.trim() || engine.engine_id?.trim() || fallback;
  }
  const rawName = engine.name?.trim() ?? "";
  if (rawName && !looksLikePath(rawName)) {
    return rawName;
  }
  const candidates = [
    engine.cli_id?.trim(),
    engine.engine_id?.trim(),
    engine.engine_id?.startsWith("cli-") ? engine.engine_id.slice(4).trim() : undefined,
    rawName ? commandBaseName(rawName) : undefined,
    engine.path ? commandBaseName(engine.path) : undefined,
  ].filter((c): c is string => Boolean(c));
  for (const key of candidates) {
    const matched = CLI_DISPLAY_NAMES[key] ?? CLI_DISPLAY_NAMES[key.toLowerCase()];
    if (matched) return matched;
  }
  if (rawName) return commandBaseName(rawName) || fallback;
  if (engine.path) return commandBaseName(engine.path) || fallback;
  return engine.engine_id?.trim() || fallback;
}

export function engineModelLabel(
  engine: Partial<EngineListRow> | null | undefined,
  detectedModels?: string[],
): string {
  const model = engine?.model?.trim();
  const isDefault =
    !model ||
    model.toLowerCase().includes("cli default") ||
    model.toLowerCase() === "default";
  if (!isDefault) return model;
  const firstDetected = detectedModels?.find(
    (m) => m?.trim() && m.toLowerCase() !== "default",
  );
  return firstDetected ? `Auto (${firstDetected.trim()})` : "Auto";
}

export type CliConnectionTestState = {
  status: "untested" | "testing" | "ok" | "failed";
  latencyMs?: number;
  replyPreview?: string | null;
  error?: string | null;
};

const cliTestListeners = new Set<Listener>();
let cliTestStates: Record<string, CliConnectionTestState> = {};

function emitCliTest(): void {
  cliTestListeners.forEach((listener) => listener());
}

export function resetCliTestStatesForTests(): void {
  cliTestStates = {};
  emitCliTest();
}

export function setCliTestState(cliId: string, state: CliConnectionTestState): void {
  if (!cliId) return;
  cliTestStates = { ...cliTestStates, [cliId]: state };
  emitCliTest();
}

export function getCliTestState(cliId?: string | null): CliConnectionTestState {
  if (!cliId) return { status: "untested" };
  return cliTestStates[cliId] ?? { status: "untested" };
}

export function useCliTestStates(): Record<string, CliConnectionTestState> {
  const [states, setStates] = useState<Record<string, CliConnectionTestState>>(() => cliTestStates);
  useEffect(() => {
    const onChange = () => setStates(cliTestStates);
    cliTestListeners.add(onChange);
    return () => {
      cliTestListeners.delete(onChange);
    };
  }, []);
  return states;
}

/** Mutually exclusive 3-state dot for Home composer capsule. */
export function engineStatusDotKind(
  engine: EngineListRow | null | undefined,
  testStates: Record<string, CliConnectionTestState>,
): "ok" | "idle" | "err" {
  if (!engine) return "err";
  if (engine.kind === "api") {
    return engine.key_configured && !engine.key_locked ? "ok" : "idle";
  }
  if (engine.installed === false) return "err";
  const key = engine.cli_id || (engine.engine_id.startsWith("cli-") ? engine.engine_id.slice(4) : engine.engine_id);
  const test = testStates[key];
  if (test?.status === "failed") return "err";
  if (test?.status === "ok") return "ok";
  return "idle";
}

export type CliModelsState = {
  models: string[];
  source: "cli" | "builtin";
  refreshing: boolean;
};

const cliModelsListeners = new Set<Listener>();
let cliModelsCache: Record<string, CliModelsState> = {};

function emitCliModels(): void {
  cliModelsListeners.forEach((listener) => listener());
}

export function resetCliModelsCacheForTests(): void {
  cliModelsCache = {};
  emitCliModels();
}

const CLI_MODELS_POLL_MS = 400;
const CLI_MODELS_MAX_POLLS = 30;

export function useCliModels(opts: {
  cliId?: string | null;
  customPath?: string;
  enabled: boolean;
}): CliModelsState & { refresh: () => void } {
  const cid = opts.cliId?.trim() || "";
  const customPath = opts.customPath?.trim() || "";
  const [state, setState] = useState<CliModelsState>(() =>
    cid && cliModelsCache[cid]
      ? cliModelsCache[cid]
      : { models: [], source: "builtin", refreshing: false },
  );
  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    if (!cid) return;
    setState(cliModelsCache[cid] ?? { models: [], source: "builtin", refreshing: false });
    const onChange = () => {
      if (cliModelsCache[cid]) setState(cliModelsCache[cid]);
    };
    cliModelsListeners.add(onChange);
    return () => {
      cliModelsListeners.delete(onChange);
    };
  }, [cid]);

  useEffect(() => {
    if (!opts.enabled || !cid) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;

    const poll = (forceRefresh: boolean) => {
      void engineCliModels({
        cli_id: cid,
        ...(customPath ? { custom_path: customPath } : {}),
        ...(forceRefresh ? { refresh: true } : {}),
      })
        .then((res) => {
          if (cancelled || !res) return;
          const next: CliModelsState = {
            models: Array.isArray(res.models) ? res.models : [],
            source: res.source === "cli" ? "cli" : "builtin",
            refreshing: Boolean(res.refreshing),
          };
          cliModelsCache = { ...cliModelsCache, [cid]: next };
          emitCliModels();
          if (next.refreshing && attempts < CLI_MODELS_MAX_POLLS) {
            attempts += 1;
            timer = setTimeout(() => poll(false), CLI_MODELS_POLL_MS);
          }
        })
        .catch(() => {
          if (cancelled) return;
          const prev = cliModelsCache[cid];
          if (prev?.refreshing) {
            cliModelsCache = {
              ...cliModelsCache,
              [cid]: { ...prev, refreshing: false },
            };
            emitCliModels();
          }
        });
    };

    poll(refreshTick > 0);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [opts.enabled, cid, customPath, refreshTick]);

  const refresh = useCallback(() => {
    setRefreshTick((t) => t + 1);
  }, []);

  return { ...state, refresh };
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
