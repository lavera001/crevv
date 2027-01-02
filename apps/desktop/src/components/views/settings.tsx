/**
 * settings.tsx — Settings 页（原型 renderSettings() 默认态的原样移植 + 功能行为 A）
 *
 * 负责：230px 左导航（‹ Back to Home + 8 分区）+ 右侧 content-card；八个分区
 * （models / general / instructions / memory / media / mcp / privacy / about）
 * 的右栏内容照搬原型（L7065-7173 与四个 pane builder L6737-7062），左栏点击
 * 真切换（active 类迁移 + 右栏内容切换，功能行为 A）。
 * 不负责：样式（settings.css.ts；accounts-grid 复用 persona.css.ts）；保存写入、
 * probe、bridge、路由与三态机制。
 * 存在理由：原型切 section 只换右卡、左导航不重绘（点击处理 L9432），React 侧
 * 用 useState 承载 section（初始 MOCK_SETTINGS.section）；providerTab 与
 * Available CLIs 展开同为此页内可见交互，一并做成真切换。
 * 测试契约：page-settings / settings-shell / settings-nav-pane /
 * settings-nav-<section> / settings-content-card；分区切换断言（b4）。
 * 数据全部来自 bridge-contract.draft.ts（MOCK_SETTINGS + b4 目录常量）。
 */

import {
  cliScanGuard,
  generationLabel,
  installConfirmCommand,
  installErrorSentence,
  installPhaseLabel,
} from "../../lib/cliScan";
import { LANGUAGE_OPTIONS, normalizeLanguageCode } from "../../lib/language";
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type CSSProperties } from "react";
import { createDefaultSettings } from "../state/initial";
import {
  BYOK_PROVIDERS,
  MARKETING_CALENDAR_REGIONS,
  MARKETING_CALENDAR_STORAGE_KEY,
  MEDIA_COMING_SOON,
  MEDIA_PROVIDERS,
  type SettingsState,
} from "../../bridge-contract.draft";
import {
  REGION_CODES,
  formatSelection,
  parseSelection,
  type RegionCode,
} from "../../marketingCalendarSelection";
import { PageStates } from "../ui/PageStates";
import { DarkSelect } from "../ui/DarkSelect";
import { Modal } from "../ui/Modal";
import { PLATFORM_NAME, PlatformMark, UiIcon, type UiIconName } from "../icons";
import {
  apiKeyStatusLabel,
  cliKeyModeLabel,
  ENGINE_MODE_HINT,
  engineDisplayName,
  notifyEnginesChanged,
  setCliTestState,
  useCliModels,
  useCliTestStates,
} from "../../lib/engines";
import { clearDraftSyncCache } from "../../lib/draftSync";
import { notifyPublishHistoryChanged } from "../../lib/publishHistory";
import { ActionButton, Block, PageFrame, stateFlags, type ViewState } from "./shared";
import { useWorkbenchDataOptional, useWorkbenchDispatchOptional, useWorkbenchStoreOptional } from "../state/WorkbenchProvider";
import { isPlatformLiveConnectable } from "../state/socialStatus";
import type { WorkbenchAction } from "../state/actions";
import type { SettingsStateExtra, WorkbenchData, WorkbenchStore } from "../state/types";
import { createInitialWorkbenchData, createInitialWorkbenchUi } from "../state/initial";
import {
  MAX_ARCHIVE_BYTES,
  buildEnvelope,
  hydrateFromEnvelope,
  persistWorkbenchNow,
  readDiskSlots,
  requestSkipNextHydrationWrite,
  setPersistenceSuspended,
  stringifyEnvelope,
  utf8ByteLength,
  validateWorkbenchData,
  withMemoryApiKeys,
} from "../state/localSave";
import { workbenchReducer } from "../state/reducer";
import {
  createDefaultSchedulerClock,
  markPostImportScanPending,
  resolveEventDueMs,
  scanDueCalendarEvents,
  setPostImportReviewNotice,
} from "../../lib/calendarScheduler";
import { hydrateWorkbench, serializeWorkbench } from "../state/persist";
import { navigateTo } from "../navigate";
import {
  BridgeCallError,
  NODEJS_DOWNLOAD_URL,
  backupExport,
  backupImport,
  backupReset,
  engineCliLoginCancel,
  engineCliLoginInput,
  engineCliLoginPoll,
  engineCliLoginStart,
  engineCliInstallCancel,
  engineCliInstallCurrent,
  engineCliInstallPoll,
  engineCliInstallStart,
  engineCliScan,
  engineConfigDelete,
  engineConfigSave,
  engineList,
  engineOllamaLocalProbe,
  engineSecretDelete,
  engineSecretSet,
  engineSecretUnlock,
  engineSetActive,
  engineTestCli,
  openExternalUrl,
  mediaProviderDelete,
  mediaProviderSave,
  mediaSecretSet,
  type BackupImportDryRunResult,
  type BackupImportSummary,
  type CliLoginProbeResult,
  type CliInstallPollResult,
  type CliScanRow,
  type OllamaLocalProbeResult,
} from "../../bridge";

const MAX_BACKUP_BYTES = 20 * 1024 * 1024;
const EXPORT_HISTORY_IMPACT =
  "Publish history will be written into the backup file, including account identifiers and post links, but never keys or social credentials. If this backup is later imported with publish history selected, those records will participate in duplicate-publish default blocking.";
const IMPORT_HISTORY_IMPACT =
  "Imported publish history will participate in duplicate-publish default blocking, so publishing identical content later may be blocked as a duplicate.";
const RESET_HISTORY_IMPACT =
  "After clearing publish history, duplicate-publish default blocking will no longer reference these records, so previously published content could be posted again.";

function backupFileName(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `crevv-backup-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}.json`;
}

function downloadJsonFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function isRegionCodeValue(value: unknown): value is RegionCode {
  return typeof value === "string" && (REGION_CODES as readonly string[]).includes(value);
}

function syncMarketingStorageFromData(data: WorkbenchData): { defaultRegion: RegionCode; manualRegions: RegionCode[] } {
  const raw = (data.settings as SettingsStateExtra).marketingRegions;
  if (raw && typeof raw === "object" && isRegionCodeValue(raw.defaultRegion)) {
    const manual = Array.isArray(raw.manualRegions) ? raw.manualRegions.filter(isRegionCodeValue) : [];
    const encoded = formatSelection({ default_region: raw.defaultRegion, manual_regions: manual });
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(MARKETING_CALENDAR_STORAGE_KEY, encoded);
    }
    return { defaultRegion: raw.defaultRegion, manualRegions: manual };
  }
  if (typeof localStorage !== "undefined") {
    localStorage.removeItem(MARKETING_CALENDAR_STORAGE_KEY);
  }
  return { defaultRegion: "US", manualRegions: [] };
}

function validateBackupOnFrontend(payload: string): string | null {
  if (utf8ByteLength(payload) > MAX_BACKUP_BYTES) {
    return "Backup file exceeds the 20 MB limit.";
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return "Backup file is not valid JSON.";
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return "Invalid backup format: top-level value must be a JSON object.";
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.format !== "crevv-backup") {
    return "Invalid backup format: missing or unsupported format field.";
  }
  if (typeof obj.backupVersion !== "number" || !Number.isInteger(obj.backupVersion) || obj.backupVersion < 1) {
    return "Invalid backup format: backupVersion must be a positive integer.";
  }
  if (obj.backupVersion > 1) {
    return `Incompatible backup version: ${obj.backupVersion} is newer than supported version 1.`;
  }
  if (!obj.workbench || typeof obj.workbench !== "object" || Array.isArray(obj.workbench)) {
    return "Invalid backup format: missing workbench object.";
  }
  const wbObj = obj.workbench as { schemaVersion?: unknown };
  if (typeof wbObj.schemaVersion !== "number") {
    return "Invalid backup format: workbench.schemaVersion must be a number.";
  }
  if (wbObj.schemaVersion > 1) {
    return `Incompatible workbench schema version: ${wbObj.schemaVersion} is newer than supported version 1.`;
  }
  const wbBytes = utf8ByteLength(JSON.stringify(obj.workbench));
  if (wbBytes > MAX_ARCHIVE_BYTES) {
    return "Backup workbench data exceeds the 5 MB limit.";
  }
  const hydrated = hydrateWorkbench(obj.workbench);
  if (!hydrated) {
    return "Backup workbench data is corrupted or missing required fields.";
  }
  const validated = validateWorkbenchData(hydrated.data);
  if (!validated) {
    return "Backup workbench data failed validation.";
  }
  return null;
}

function storeForResetEnvelope(data: WorkbenchData): WorkbenchStore {
  return {
    data,
    ui: createInitialWorkbenchUi(),
    past: [],
    future: [],
    dirty: false,
    hydrated: true,
  };
}

type EngineListRow = {
  kind: "cli" | "api";
  engine_id: string;
  name: string;
  installed?: boolean;
  path?: string;
  key_configured?: boolean;
  key_locked?: boolean;
  cli_key_env?: string;
  cli_key_mask?: string;
  suggested_key_env?: string;
  keyless?: boolean;
  base_url?: string;
  auth_mode?: string;
  model?: string;
};

function parseEngineList(raw: unknown): EngineListRow[] {
  if (!raw || typeof raw !== "object") return [];
  const rows = (raw as { engines?: unknown }).engines;
  if (!Array.isArray(rows)) return [];
  return rows.filter(
    (r): r is EngineListRow => Boolean(r && typeof r === "object" && typeof (r as { engine_id?: unknown }).engine_id === "string"),
  );
}

function cliStatusBadge(
  status: CliScanRow["status"],
  cli?: CliScanRow,
): { label: string; cls: string } {
  switch (status) {
    case "installed":
      return { label: "Installed", cls: "badge-active" };
    case "found_not_launchable":
      return { label: "Broken", cls: "badge-neutral" };
    case "error":
      return { label: "Scan error", cls: "badge-neutral" };
    default:
      return cli?.install_capability === "manual_only"
        ? { label: "Not installed · manual install", cls: "badge-neutral" }
        : { label: "Not installed", cls: "badge-neutral" };
  }
}

/// CV-54 AC-CV54-10 SSRF 前端门禁：仅 HTTPS 或 loopback 明文 HTTP；
/// 禁 userinfo / query / fragment 携带 key。真正的信任边界在 core 的
/// validate_draft_endpoint，这里只做「显然不安全」的前置拦截 + 友好文案。
export function engineEndpointAllowed(baseUrl: string): boolean {
  if (!baseUrl.trim()) return false;
  let u: URL;
  try { u = new URL(baseUrl); } catch { return false; }
  if (u.username || u.password || u.search || u.hash) return false;
  if (u.protocol === "https:") return true;
  if (u.protocol === "http:") {
    const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "127.0.0.1" || host === "::1" || host === "localhost";
  }
  return false;
}

/// CV-54 AC-CV54-9：cli 免 key，base_url/key_ref 必为 None（不传）；
/// api 仅带 base_url/model，模型 ID 由 EngineEntry.model 提供，零硬编码。
export function buildEngineConfig(input: {
  kind: "cli" | "api";
  engine_id: string;
  base_url?: string;
  model?: string;
}) {
  if (input.kind === "cli") return { kind: "cli" as const, engine_id: input.engine_id };
  return {
    kind: "api" as const,
    engine_id: input.engine_id,
    base_url: input.base_url,
    model: input.model,
  };
}

/// CV-54 T5 Save 流程：SSRF 前置门禁 → engineConfigSave →（有 key 才）engineSecretSet
/// 写一次 → engineList 刷新（零 key 字段）。所有写操作经 bridge，错误只回友好文案，
/// 绝不回显 key / passphrase / raw 报文。notify 回调隔离 store 写入以便单测。
export async function saveApiProvider(
  sel: string,
  label: string,
  draft: { baseUrl?: string; model?: string; secret?: string },
  passphrase: string,
  clearPassphrase: () => void,
  notify: (action: WorkbenchAction) => void,
): Promise<void> {
  const baseUrl = String(draft.baseUrl ?? "");
  const secret = String(draft.secret ?? "");
  if (!engineEndpointAllowed(baseUrl)) {
    notify({ type: "ui/toast", text: "Endpoint rejected by security check: only HTTPS or local loopback HTTP is allowed" });
    return;
  }
  if (secret && !passphrase.trim()) {
    notify({ type: "ui/toast", text: "Enter your local keyring passphrase before saving the key" });
    return;
  }
  // CV-141: the local Ollama entry saves under its canonical id and
  // never touches the secret store.
  const keylessLocal = sel === "ollama-local";
  if (keylessLocal && !String(draft.model ?? "").trim()) {
    notify({ type: "ui/toast", text: "Pick a local Ollama model first — Refresh to list installed models" });
    return;
  }
  const engineId = keylessLocal ? "ollama-local" : `byok-${sel}`;
  let configSaved = false;
  try {
    await engineConfigSave(buildEngineConfig({ kind: "api", engine_id: engineId, base_url: baseUrl || undefined, model: draft.model }));
    configSaved = true;
    if (secret) {
      // key 写一次，返回恰 {stored:true}；key 与口令都不回显。
      await engineSecretSet({ engine_id: engineId, key: secret, passphrase });
    }
    await engineList();
    notifyEnginesChanged();
    notify({ type: "settings/setProvider", providerId: sel, patch: { name: label } });
    notify({ type: "ui/toast", text: keylessLocal ? `Saved ${label} · no key needed` : secret ? `Saved ${label} · key stored locally` : `Saved ${label}` });
    clearPassphrase();
  } catch {
    if (configSaved) {
      await engineList().catch(() => {});
      notifyEnginesChanged();
      notify({ type: "ui/toast", text: `Saved ${label} config, but saving the API key failed. Check your local passphrase and try again.` });
      return;
    }
    // 友好文案，绝不回显 raw key / 对端报文。
    notify({ type: "ui/toast", text: "Save failed: check engine configuration and local passphrase" });
  }
}

function mediaProviderForms(kinds: string[]): Array<"image" | "video" | "audio" | "music"> {
  const out: Array<"image" | "video" | "audio" | "music"> = [];
  for (const raw of kinds ?? []) {
    const k = raw.toLowerCase();
    if (k.includes("video") && !out.includes("video")) out.push("video");
    else if (k.includes("music") && !out.includes("music")) out.push("music");
    else if ((k.includes("audio") || k.includes("tts") || k.includes("voice")) && !out.includes("audio")) out.push("audio");
    else if (k.includes("image") && !out.includes("image")) out.push("image");
  }
  return out.length ? out : ["image"];
}

function mediaSlotId(
  providerId: string,
  form: "image" | "video" | "audio" | "music",
  forms: Array<"image" | "video" | "audio" | "music">,
): string {
  return forms.length > 1 && form !== forms[0] ? `${providerId}-${form}` : providerId;
}

function sanitizeMediaSaveError(err: unknown, key: string, passphrase: string): string {
  const raw = err instanceof BridgeCallError
    ? (err.rawMessage || err.message)
    : err instanceof Error
      ? err.message
      : "Save failed: check media provider configuration and local passphrase";
  let cleaned = raw.trim() || "Save failed: check media provider configuration and local passphrase";
  if (key) cleaned = cleaned.split(key).join("[redacted]");
  if (passphrase) cleaned = cleaned.split(passphrase).join("[redacted]");
  if (/sk-[A-Za-z0-9_-]+|AIza[A-Za-z0-9_-]+/.test(cleaned)) {
    return "Save failed: check media provider configuration and local passphrase";
  }
  return cleaned;
}

const ERROR = "Failed to load settings: make sure crevv-core is running";
const SECTIONS = ["models", "memory", "mcp", "media", "instructions", "privacy", "about", "backup"];

/// 原型 renderSettings 的 navItems（L7067-7076，icon/label 逐字）。
const NAV_ITEMS: Array<{ id: string; label: string; icon: UiIconName }> = [
  { id: "models", label: "Models & providers", icon: "bolt" },
  { id: "general", label: "General", icon: "edit" },
  { id: "instructions", label: "Instructions & rules", icon: "shield" },
  { id: "memory", label: "Memory", icon: "radar" },
  { id: "media", label: "Media providers", icon: "film" },
  { id: "mcp", label: "Crevv MCP", icon: "plug" },
  { id: "privacy", label: "Privacy & Backup", icon: "lock" },
  { id: "about", label: "About", icon: "sparkles" },
];

/// 原型 STUDIO_TYPE_KEYS（write/picture/video/audio/music）与 typeLabel（L2050-2064）。
const STUDIO_TYPE_KEYS = ["write", "picture", "video", "audio", "music"];
function typeLabel(kind: string): string {
  const labels: Record<string, string> = { write: "Draft", picture: "Image", video: "Video", audio: "Audio", music: "Music" };
  return labels[kind] ?? kind;
}

/// 原型 formatBytes()（L1737 逐字）。
function formatBytes(bytes: number): string {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/// 原型 providerFor()：BYOK 表内查找，缺省第一条。
function providerFor(pid: string) {
  return BYOK_PROVIDERS.find((x) => x.id === pid) ?? BYOK_PROVIDERS[0];
}

/// 原型 providerDraftFor() 的纯派生版（不改 mock state；默认态字段 L6733 逐字）。
function providerDraftFor(s: SettingsState, pid: string) {
  const saved = (s as SettingsState & { providerDrafts?: Record<string, { baseUrl: string; maxTokens: string; model: string; memoryModel: string }> }).providerDrafts?.[pid];
  if (saved) return saved;
  const p = providerFor(pid);
  return { baseUrl: p.baseUrl, maxTokens: "", model: p.models[0] ?? "", memoryModel: "same" };
}

/// 原型 cliLogoBox()（L6713）：tint 按首字符奇偶。
function CliLogoBox({ name, size }: { name: string; size: number }) {
  const tint = ["sky-soft", "ground-rail"][name.charCodeAt(0) % 2];
  return (
    <span
      className="cli-logo-box"
      style={{ width: `${size}px`, height: `${size}px`, borderRadius: "8px", fontSize: `${Math.round(size * 0.46)}px`, background: `var(--${tint})`, color: "var(--ink-ui)" }}
    >
      {name.slice(0, 1)}
    </span>
  );
}

function SkeletonSettings() {
  return (
    <div data-testid="settings-skeleton" className="settings-shell">
      <div style={{ display: "grid", gap: "4px" }}>
        {SECTIONS.map((s) => <Block key={s} w="100%" h={30} id={`settings-skeleton-nav-${s}`} />)}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(2,1fr)", gap: "12px" }}>
        {[0, 1, 2, 3, 4, 5].map((i) => <Block key={i} w="100%" h={58} id={`settings-skeleton-row-${i}`} />)}
      </div>
    </div>
  );
}

export function SettingsView({ state = "populated" }: { state?: ViewState }) {
  // CV-50：有 Provider 读写 store；无 Provider 降级 MOCK，外观零漂移。
  const store = useWorkbenchDataOptional();
  const fullStore = useWorkbenchStoreOptional();
  const dispatch = useWorkbenchDispatchOptional();
  const act = (a: WorkbenchAction) => dispatch?.(a);
  const s: SettingsStateExtra = store?.settings ?? createDefaultSettings();
  const [section, setSectionLocal] = useState(s.section ?? "models");
  const [providerTab, setProviderTabLocal] = useState(s.providerTab ?? "local-cli");
  const [showAvailableClis, setShowAvailableClis] = useState(s.showAvailableClis ?? true);
  const [cliCmdDraft, setCliCmdDraft] = useState("");
  const [baseUrlUnlocked, setBaseUrlUnlocked] = useState(false);
  // Component-local secret & passphrase: NEVER written to store or localSave.
  const [providerApiKeyDraft, setProviderApiKeyDraft] = useState("");
  const [providerPassphrase, setProviderPassphrase] = useState("");
  const [engineRows, setEngineRows] = useState<EngineListRow[]>([]);
  const [cliScanRows, setCliScanRows] = useState<CliScanRow[]>([]);
  const [cliScannedAt, setCliScannedAt] = useState<string | null>(null);
  const [cliScanning, setCliScanning] = useState(false);
  const [cliScanError, setCliScanError] = useState<string | null>(null);
  const [customPaths, setCustomPaths] = useState<Record<string, string>>(() => {
    try { return JSON.parse(localStorage.getItem("crevv.customCliPaths") ?? "{}"); } catch { return {}; }
  });
  useEffect(() => { try { localStorage.setItem("crevv.customCliPaths", JSON.stringify(customPaths)); } catch {} }, [customPaths]);
  const [customArgsDrafts, setCustomArgsDrafts] = useState<Record<string, string>>({});
  const [cliModelSearchById, setCliModelSearchById] = useState<Record<string, string>>({});
  const [cliAdvancedOpen, setCliAdvancedOpen] = useState<Record<string, boolean>>({});
  // CV-129 per-CLI key drafts: component-local only, never stored.
  const [cliKeyDrafts, setCliKeyDrafts] = useState<Record<string, { env: string; key: string; passphrase: string }>>({});
  const [cliActionBusy, setCliActionBusy] = useState<string | null>(null);
  // CV-131 embedded CLI sign-in panel. Output/input live only in component
  // state; the CLI owns its credentials, Crevv stores no password or code.
  const [cliLoginPanel, setCliLoginPanel] = useState<{
    cliId: string;
    sessionId: string | null;
    command: string | null;
    output: string;
    offset: number;
    state: string;
    probe: CliLoginProbeResult | null;
    nextStep: string | null;
    error: string | null;
  } | null>(null);
  const [cliLoginInput, setCliLoginInput] = useState("");
  const cliLoginRetriedRef = useRef<string | null>(null);
  // CV-140 install UI state: pure reflection of core poll + scan.
  const [installConfirmCliId, setInstallConfirmCliId] = useState<string | null>(null);
  const [manualCliId, setManualCliId] = useState<string | null>(null);
  const [installPoll, setInstallPoll] = useState<CliInstallPollResult | null>(null);
  const [installStartError, setInstallStartError] = useState<string | null>(null);
  const [scanMeta, setScanMeta] = useState<{
    nodeVersion?: string;
    npmVersion?: string;
    platformSupported?: boolean;
  }>({});
  const cliTestStates = useCliTestStates();
  const [showGetKeyInfo, setShowGetKeyInfo] = useState(false);
  // CV-141 local Ollama probe state: models come only from a live probe.
  const [ollamaProbe, setOllamaProbe] = useState<OllamaLocalProbeResult | null>(null);
  const [ollamaProbing, setOllamaProbing] = useState(false);
  const [ollamaModel, setOllamaModel] = useState("");
  const ollamaProbeSeqRef = useRef(0);
  const [mediaDraft, setMediaDraft] = useState<Record<string, string>>({});
  const [mediaPassphrase, setMediaPassphrase] = useState("");
  const [mediaSelectedForm, setMediaSelectedForm] = useState<"image" | "video" | "audio" | "music" | null>(null);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [mediaSaving, setMediaSaving] = useState(false);
  const [mediaKeyShown, setMediaKeyShown] = useState(false);
  const [rulesDraft, setRulesDraft] = useState<string | null>(null);
  const [memDraft, setMemDraft] = useState({ scope: "", title: "", text: "" });
  /// CV-50 E15：Add MCP 表单草稿（原型 newMcpNameInput / newMcpEndpointInput /
  /// newMcpDescInput 受控化；空名按原型静默不添加）。
  const [mcpDraft, setMcpDraft] = useState({ name: "", endpoint: "", desc: "" });
  const importFileInputRef = useRef<HTMLInputElement>(null);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupStatus, setBackupStatus] = useState<{ kind: "ok" | "error" | "warn"; text: string } | null>(null);
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [exportIncludeHistory, setExportIncludeHistory] = useState(false);
  const [importModal, setImportModal] = useState<{ payload: string; summary: BackupImportSummary } | null>(null);
  const [importIncludeHistory, setImportIncludeHistory] = useState(false);
  const [resetModalOpen, setResetModalOpen] = useState(false);
  const [resetClearHistory, setResetClearHistory] = useState(false);
  const patchDraft = (pid: string, key: string, value: string) => act({ type: "settings/updateProviderDraft", providerId: pid, patch: { [key]: value } });
  const setSection = (next: string) => { setSectionLocal(next); act({ type: "settings/setSection", section: next }); };
  const setProviderTab = (next: string) => { setProviderTabLocal(next); act({ type: "settings/setSection", section: section, providerTab: next }); };
  const apiEngineRows = engineRows.filter((e) => e.kind === "api");
  const agentCliRows = cliScanRows.filter((c) => c.group === "agent");
  const savedCliRows = agentCliRows.filter((c) => c.saved || c.status === "installed");

  // Clear typed API key & passphrase on unmount so plaintext never lingers.
  useEffect(() => {
    return () => {
      setProviderApiKeyDraft("");
      setProviderPassphrase("");
      setMediaPassphrase("");
      setMediaDraft({});
    };
  }, []);

  const closeExportModal = () => {
    setExportModalOpen(false);
    setExportIncludeHistory(false);
  };

  const closeImportModal = () => {
    setImportModal(null);
    setImportIncludeHistory(false);
  };

  const closeResetModal = () => {
    setResetModalOpen(false);
    setResetClearHistory(false);
  };

  const openExportModal = () => {
    setExportIncludeHistory(false);
    setExportModalOpen(true);
  };

  const openResetModal = () => {
    setResetClearHistory(false);
    setResetModalOpen(true);
  };

  const syncLocalStateFromWorkbench = (data: WorkbenchData, preserveMarketingFromStorage: boolean) => {
    const nextSettings = data.settings as SettingsStateExtra;
    setSectionLocal(nextSettings.section ?? "models");
    setProviderTabLocal(nextSettings.providerTab ?? "local-cli");
    setShowAvailableClis(nextSettings.showAvailableClis ?? true);
    setRulesDraft(null);
    if (!preserveMarketingFromStorage) {
      const mkt = syncMarketingStorageFromData(data);
      setMktDefault(mkt.defaultRegion);
      setMktManual(mkt.manualRegions);
      setMktSaved(false);
    }
  };

  const handleConfirmExport = async () => {
    const includePublishHistory = exportIncludeHistory;
    closeExportModal();
    setBackupBusy(true);
    setBackupStatus(null);
    try {
      const res = await backupExport({ includePublishHistory });
      const content = JSON.stringify(res.backup, null, 2);
      downloadJsonFile(backupFileName(), content);
      const warnings = Array.isArray(res.warnings) ? res.warnings : [];
      if (warnings.length > 0) {
        const text = `Backup exported with notice: ${warnings.join(" ")}`;
        setBackupStatus({ kind: "warn", text });
        act({ type: "ui/toast", text });
      } else {
        const text = "Backup JSON download started.";
        setBackupStatus({ kind: "ok", text });
        act({ type: "ui/toast", text });
      }
    } catch (err) {
      const text = err instanceof Error ? err.message : "Export failed.";
      setBackupStatus({ kind: "error", text });
      act({ type: "ui/toast", text });
    } finally {
      setBackupBusy(false);
    }
  };

  const handleImportFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setBackupBusy(true);
    setBackupStatus(null);
    try {
      const payload = await file.text();
      const localErr = validateBackupOnFrontend(payload);
      if (localErr) {
        setBackupStatus({ kind: "error", text: localErr });
        act({ type: "ui/toast", text: localErr });
        return;
      }
      const dry = (await backupImport({ payload, dryRun: true })) as BackupImportDryRunResult;
      if (!dry?.valid || !dry.summary) {
        const msg = "Backup validation failed.";
        setBackupStatus({ kind: "error", text: msg });
        act({ type: "ui/toast", text: msg });
        return;
      }
      setImportIncludeHistory(false);
      setImportModal({ payload, summary: dry.summary });
    } catch (err) {
      const text = err instanceof Error ? err.message : "Backup validation failed.";
      setBackupStatus({ kind: "error", text });
      act({ type: "ui/toast", text });
    } finally {
      setBackupBusy(false);
    }
  };

  const handleConfirmImport = async () => {
    if (!importModal) return;
    const { payload, summary } = importModal;
    const importPublishHistory = summary.hasPublishHistory ? importIncludeHistory : false;
    closeImportModal();
    setBackupBusy(true);
    setBackupStatus(null);
    setPersistenceSuspended(true);
    try {
      await backupImport({ payload, dryRun: false, importPublishHistory });
      const slots = await readDiskSlots();
      const hydrated = hydrateFromEnvelope(slots.main);
      if (!hydrated) {
        throw new Error("Imported workbench could not be reloaded from disk.");
      }
      const importNowIso = new Date().toISOString();
      let importData = hydrated.data;
      const tempStore: WorkbenchStore = {
        data: importData,
        ui: createInitialWorkbenchUi(),
        past: [],
        future: [],
        dirty: false,
        hydrated: true,
      };
      const normalizedStore = workbenchReducer(tempStore, {
        type: "calendar/scheduleImportNormalize",
        nowIso: importNowIso,
      });
      importData = normalizedStore.data;
      let importChanged = normalizedStore.data !== hydrated.data;

      // Mark overdue items past the 24h grace window as missed locally (zero network preflight).
      const clock = createDefaultSchedulerClock();
      const postImportActions: WorkbenchAction[] = [];
      await scanDueCalendarEvents({
        events: importData.calendar.events,
        scheduleRuns: importData.calendar.scheduleRuns,
        clock,
        trigger: "startup_catch_up",
        postImportOnly: true,
        dispatch: (a) => postImportActions.push(a),
        getLatestEvent: (eventId) => importData.calendar.events.find((ev) => ev.id === eventId),
      });
      if (postImportActions.length > 0) {
        let curStore: WorkbenchStore = { ...normalizedStore, data: importData };
        for (const a of postImportActions) {
          curStore = workbenchReducer(curStore, a);
        }
        importData = curStore.data;
        importChanged = true;
      }

      const hasPendingOverdue = importData.calendar.events.some((ev) => {
        if (ev.status !== "scheduled" || ev.scheduleRun) return false;
        const dueMs = resolveEventDueMs(ev, clock);
        return dueMs !== null && clock.nowMs() >= dueMs;
      });
      markPostImportScanPending(true);
      setPostImportReviewNotice(hasPendingOverdue);

      syncLocalStateFromWorkbench(importData, false);
      requestSkipNextHydrationWrite();
      act({ type: "persist/hydrate", data: importData });
      if (importChanged) {
        setPersistenceSuspended(false);
        await persistWorkbenchNow(importData);
      }
      clearDraftSyncCache();
      notifyEnginesChanged();
      await refreshEngines();
      if (importPublishHistory) {
        notifyPublishHistoryChanged();
      }
      const text = "Backup imported successfully.";
      setBackupStatus({ kind: "ok", text });
      act({ type: "ui/toast", text });
    } catch (err) {
      const text = err instanceof Error ? err.message : "Import failed. Existing data was not changed.";
      setBackupStatus({ kind: "error", text });
      act({ type: "ui/toast", text });
    } finally {
      setPersistenceSuspended(false);
      setBackupBusy(false);
    }
  };

  const handleConfirmReset = async () => {
    const clearPublishHistory = resetClearHistory;
    closeResetModal();
    setBackupBusy(true);
    setBackupStatus(null);
    setPersistenceSuspended(true);
    try {
      const initial = createInitialWorkbenchData();
      const storedMkt =
        typeof localStorage !== "undefined"
          ? localStorage.getItem(MARKETING_CALENDAR_STORAGE_KEY)
          : null;
      const parsedMkt = storedMkt ? parseSelection(storedMkt) : null;
      if (parsedMkt) {
        (initial.settings as SettingsStateExtra).marketingRegions = {
          defaultRegion: parsedMkt.default_region,
          manualRegions: [...parsedMkt.manual_regions],
        };
      }
      const workbenchPayload = stringifyEnvelope(buildEnvelope(storeForResetEnvelope(initial)));
      await backupReset({ confirm: true, clearPublishHistory, workbenchPayload });
      const slots = await readDiskSlots();
      const hydrated = hydrateFromEnvelope(slots.main);
      const nextData = hydrated?.data ?? withMemoryApiKeys(initial);
      syncLocalStateFromWorkbench(nextData, true);
      requestSkipNextHydrationWrite();
      act({ type: "persist/hydrate", data: nextData });
      clearDraftSyncCache();
      notifyEnginesChanged();
      await refreshEngines();
      if (clearPublishHistory) {
        notifyPublishHistoryChanged();
      }
      const text = "Workspace data reset to initial state.";
      setBackupStatus({ kind: "ok", text });
      act({ type: "ui/toast", text });
    } catch (err) {
      const text = err instanceof Error ? err.message : "Reset failed. Existing data was preserved.";
      setBackupStatus({ kind: "error", text });
      act({ type: "ui/toast", text });
    } finally {
      setPersistenceSuspended(false);
      setBackupBusy(false);
    }
  };

  const refreshEngines = useCallback(async () => {
    try {
      const res = await engineList();
      setEngineRows(parseEngineList(res));
    } catch {
      // Keep current list on transient bridge absence.
    }
  }, []);

  const runCliScan = useCallback(
    async (overridePaths?: Record<string, string>, force = false) => {
      setCliScanning(true);
      setCliScanError(null);
      const activeCustom: Record<string, string> = {};
      const source = overridePaths ?? customPaths;
      for (const [k, v] of Object.entries(source)) {
        const trimmed = v.trim();
        if (trimmed) activeCustom[k] = trimmed;
      }
      try {
        const res = await cliScanGuard.run(() =>
          engineCliScan({
            ...(Object.keys(activeCustom).length
              ? { custom_paths: activeCustom }
              : {}),
            ...(force ? { force: true } : {}),
          }),
        );
        // Drop stale scan_id responses (spec section 5 race guard).
        if (res && Array.isArray(res.clis) && cliScanGuard.accept(res)) {
          setCliScanRows(res.clis);
          setCliScannedAt(res.scanned_at ?? new Date().toISOString());
          setScanMeta({
            nodeVersion: res.node_version,
            npmVersion: res.npm_version,
            platformSupported: res.install_platform_supported,
          });
        }
        await refreshEngines();
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Could not scan local CLIs";
        setCliScanError(msg);
        act({ type: "ui/toast", text: msg });
      } finally {
        setCliScanning(false);
      }
    },
    [customPaths, refreshEngines],
  );

  // Auto-scan on opening Settings -> Local CLI, and recover any
  // install that is running/finished in core (survives navigation).
  useEffect(() => {
    if (section === "models" && providerTab === "local-cli") {
      void runCliScan();
      engineCliInstallCurrent()
        .then((res) => {
          if (res?.install) setInstallPoll(res.install);
        })
        .catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section, providerTab]);

  // Auto-scan on window focus regain, throttled (spec section 5d).
  useEffect(() => {
    const onFocus = () => {
      if (cliScanGuard.shouldScanOnFocus(Date.now())) {
        void runCliScan();
      }
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [runCliScan]);

  // Poll core install state until terminal, then mandatory rescan.
  useEffect(() => {
    if (!installPoll) return;
    if (["done", "failed", "cancelled"].includes(installPoll.phase)) return;
    const timer = setTimeout(() => {
      engineCliInstallPoll({ install_id: installPoll.install_id })
        .then((res) => {
          setInstallPoll(res);
          if (["done", "failed", "cancelled"].includes(res.phase)) {
            notifyEnginesChanged();
            void runCliScan(undefined, true);
          }
        })
        .catch(() => {});
    }, 500);
    return () => clearTimeout(timer);
  }, [installPoll, runCliScan]);

  const startCliInstall = async (cli: CliScanRow) => {
    setInstallStartError(null);
    try {
      const res = await engineCliInstallStart({ cli_id: cli.cli_id });
      setInstallConfirmCliId(null);
      if (!res.ok) {
        setInstallStartError(
          installErrorSentence({
            error_kind: res.error_kind,
            message: res.message,
          }),
        );
        act({
          type: "ui/toast",
          text: installErrorSentence({
            error_kind: res.error_kind,
            message: res.message,
          }),
        });
        void runCliScan(undefined, true);
        return;
      }
      if (res.install_id) {
        const poll = await engineCliInstallPoll({
          install_id: res.install_id,
        }).catch(() => null);
        if (poll) {
          setInstallPoll(poll);
          if (["done", "failed", "cancelled"].includes(poll.phase)) {
            notifyEnginesChanged();
            void runCliScan(undefined, true);
          }
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not start install";
      setInstallStartError(msg);
      act({ type: "ui/toast", text: msg });
    }
  };

  const cancelCliInstall = async () => {
    if (!installPoll) return;
    try {
      const res = await engineCliInstallCancel({
        install_id: installPoll.install_id,
      });
      setInstallPoll(res);
    } catch {
      // Poll loop will surface the truth from core.
    }
  };

  // Load saved API engines when opening API providers tab.
  useEffect(() => {
    if (section === "models" && providerTab === "api-providers") {
      void refreshEngines();
    }
  }, [section, providerTab, refreshEngines]);

  // CV-141: probe local Ollama when its chip is selected. A sequence
  // guard drops stale responses; failure renders honest guidance.
  const probeOllamaLocal = useCallback(async () => {
    const seq = ++ollamaProbeSeqRef.current;
    setOllamaProbing(true);
    try {
      const result = await engineOllamaLocalProbe({});
      if (ollamaProbeSeqRef.current !== seq) return;
      setOllamaProbe(result);
      setOllamaModel((prev) =>
        prev && result.models.includes(prev) ? prev : (result.models[0] ?? prev),
      );
    } catch {
      if (ollamaProbeSeqRef.current !== seq) return;
      setOllamaProbe({
        status: "not_running",
        base_url: "http" + "://127.0.0.1:11434/v1",
        models: [],
        embedding_only_count: 0,
        guidance:
          "Ollama is not running on this device. Install Ollama from ollama.com, start it, pull a model (for example: ollama pull qwen3:8b), then Refresh. No API key is needed.",
      });
    } finally {
      if (ollamaProbeSeqRef.current === seq) setOllamaProbing(false);
    }
  }, []);

  useEffect(() => {
    if (
      section === "models" &&
      providerTab === "api-providers" &&
      s.selectedProviderId === "ollama-local"
    ) {
      void probeOllamaLocal();
    }
  }, [section, providerTab, s.selectedProviderId, probeOllamaLocal]);

  // CV-58: marketing calendar regions. Stored as the raw encode() string in
  // an independent localStorage key; malformed values fall back to the default.
  const [mktDefault, setMktDefault] = useState<RegionCode>(() => {
    const stored =
      typeof localStorage !== "undefined"
        ? localStorage.getItem(MARKETING_CALENDAR_STORAGE_KEY)
        : null;
    return (stored && parseSelection(stored)?.default_region) || "US";
  });
  const [mktManual, setMktManual] = useState<RegionCode[]>(() => {
    const stored =
      typeof localStorage !== "undefined"
        ? localStorage.getItem(MARKETING_CALENDAR_STORAGE_KEY)
        : null;
    return (stored && parseSelection(stored)?.manual_regions) || [];
  });
  const [mktSaved, setMktSaved] = useState(false);
  const saveMarketingRegions = () => {
    const encoded = formatSelection({
      default_region: mktDefault,
      manual_regions: mktManual,
    });
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(MARKETING_CALENDAR_STORAGE_KEY, encoded);
    }
    // CV-76 E12：地区选择写入 store（可往返读回），重复点不产生重复键。
    act({
      type: "settings/setLocalMeta",
      patch: { marketingRegions: { defaultRegion: mktDefault, manualRegions: [...mktManual] } },
    });
    setMktSaved(true);
  };
  const toggleManualRegion = (code: RegionCode) => {
    setMktSaved(false);
    setMktManual((current) =>
      current.includes(code) ? current.filter((r) => r !== code) : [...current, code],
    );
  };

  const activateCliRow = async (cli: CliScanRow) => {
    const customPath = customPaths[cli.cli_id]?.trim();
    const command = customPath || cli.path || "";
    const engineId = cli.engine_id ?? `cli-${cli.cli_id}`;
    if (!cli.saved && !command) {
      act({ type: "ui/toast", text: `${cli.name} is not installed yet` });
      return;
    }
    setCliActionBusy(cli.cli_id);
    try {
      if (cli.saved) {
        await engineSetActive({ engine_id: engineId });
      } else {
        await engineConfigSave({
          kind: "cli",
          engine_id: engineId,
          cli_id: cli.cli_id,
          command,
          set_active: true,
        });
      }
      // Keep Home synced when switching Active CLI in Settings.
      act({ type: "home/setEngine", engineId });
      notifyEnginesChanged();
      await runCliScan();
      act({ type: "ui/toast", text: `Activated ${cli.name}` });
    } catch (err) {
      act({ type: "ui/toast", text: err instanceof Error ? err.message : "Failed to activate CLI" });
    } finally {
      setCliActionBusy(null);
    }
  };

  const saveCliModel = async (cli: CliScanRow, nextModel: string) => {
    const normalized = nextModel.trim();
    const modelValue =
      !normalized ||
      normalized.toLowerCase() === "cli default" ||
      normalized.toLowerCase() === "default"
        ? ""
        : normalized;
    const engineId = cli.engine_id ?? `cli-${cli.cli_id}`;
    const customPath = customPaths[cli.cli_id]?.trim();
    const command = customPath || cli.path || undefined;
    if (!cli.saved && !command) {
      act({ type: "ui/toast", text: `${cli.name} is not installed yet` });
      return;
    }
    setCliScanRows((prev) =>
      prev.map((row) =>
        row.cli_id === cli.cli_id
          ? { ...row, model: modelValue || null }
          : row,
      ),
    );
    setCliActionBusy(cli.cli_id);
    try {
      await engineConfigSave({
        kind: "cli",
        engine_id: engineId,
        cli_id: cli.cli_id,
        ...(cli.saved ? {} : { command, set_active: true }),
        model: modelValue,
      });
      if (!cli.saved) {
        act({ type: "home/setEngine", engineId });
      }
      notifyEnginesChanged();
      await runCliScan();
    } catch (err) {
      act({ type: "ui/toast", text: err instanceof Error ? err.message : "Failed to save CLI model" });
    } finally {
      setCliActionBusy(null);
    }
  };

  const saveCliCustomArgs = async (cli: CliScanRow) => {
    const raw = customArgsDrafts[cli.cli_id] ?? (cli.custom_args ?? []).join(" ");
    const parsedArgs = raw.trim() ? raw.trim().split(/\s+/).filter(Boolean) : [];
    const engineId = cli.engine_id ?? `cli-${cli.cli_id}`;
    const command = customPaths[cli.cli_id]?.trim() || cli.path || undefined;
    if (!cli.saved && !command) return;
    setCliActionBusy(cli.cli_id);
    try {
      await engineConfigSave({
        kind: "cli",
        engine_id: engineId,
        cli_id: cli.cli_id,
        ...(cli.saved ? {} : { command, set_active: true }),
        args: parsedArgs,
      });
      notifyEnginesChanged();
      await runCliScan();
      act({ type: "ui/toast", text: `Saved arguments for ${cli.name}` });
    } catch (err) {
      act({ type: "ui/toast", text: err instanceof Error ? err.message : "Failed to save CLI arguments" });
    } finally {
      setCliActionBusy(null);
    }
  };

  const testCliRow = async (cli: CliScanRow) => {
    if (cli.supported === false) {
      const msg = `${cli.name} is not supported for generation yet.`;
      setCliTestState(cli.cli_id, { status: "failed", error: msg });
      return;
    }
    setCliTestState(cli.cli_id, { status: "testing" });
    try {
      const res = await engineTestCli({
        cli_id: cli.cli_id,
        ...(cli.model ? { model: cli.model } : {}),
        ...(customPaths[cli.cli_id]?.trim() ? { custom_path: customPaths[cli.cli_id].trim() } : {}),
      });
      if (res?.ok) {
        setCliTestState(cli.cli_id, {
          status: "ok",
          latencyMs: res.latency_ms,
          replyPreview: res.reply_preview,
        });
      } else {
        setCliTestState(cli.cli_id, {
          status: "failed",
          error: res?.error || `${cli.name} failed to respond.`,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Connection test failed.";
      setCliTestState(cli.cli_id, { status: "failed", error: msg });
    }
  };

  const startCliLogin = async (cli: CliScanRow) => {
    cliLoginRetriedRef.current = null;
    setCliLoginInput("");
    try {
      const res = await engineCliLoginStart({
        cli_id: cli.cli_id,
        ...(customPaths[cli.cli_id]?.trim()
          ? { custom_path: customPaths[cli.cli_id].trim() }
          : {}),
      });
      setCliLoginPanel({
        cliId: cli.cli_id,
        sessionId: res.session_id,
        command: res.command,
        output: "",
        offset: 0,
        state: res.supported ? "running" : "unsupported",
        probe: null,
        nextStep: res.next_step,
        error: null,
      });
    } catch (err) {
      setCliLoginPanel({
        cliId: cli.cli_id,
        sessionId: null,
        command: cli.login_command ?? null,
        output: "",
        offset: 0,
        state: "error",
        probe: null,
        nextStep: cli.login_next_step ?? null,
        error: err instanceof Error ? err.message : "Could not start sign-in.",
      });
    }
  };

  const sendCliLoginInput = async (text: string, submit: boolean) => {
    if (!cliLoginPanel?.sessionId) return;
    try {
      await engineCliLoginInput({
        session_id: cliLoginPanel.sessionId,
        text,
        submit,
      });
      if (submit) setCliLoginInput("");
    } catch (err) {
      act({
        type: "ui/toast",
        text: err instanceof Error ? err.message : "Could not send sign-in input.",
      });
    }
  };

  const cancelCliLogin = async () => {
    if (!cliLoginPanel?.sessionId) return;
    try {
      await engineCliLoginCancel({ session_id: cliLoginPanel.sessionId });
    } catch {
      // Panel poll will surface the final state.
    }
  };

  // Poll streamed sign-in output; on signed-in, auto-retry the connection
  // test that surfaced the auth problem and refresh the model list.
  useEffect(() => {
    if (!cliLoginPanel?.sessionId || cliLoginPanel.state !== "running") return;
    const sessionId = cliLoginPanel.sessionId;
    let stopped = false;
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const res = await engineCliLoginPoll({
            session_id: sessionId,
            offset: cliLoginPanel.offset,
          });
          if (stopped) return;
          setCliLoginPanel((prev) =>
            prev && prev.sessionId === sessionId
              ? {
                  ...prev,
                  output: prev.output + res.output,
                  offset: res.next_offset,
                  state: res.state,
                  probe: res.probe ?? prev.probe,
                }
              : prev,
          );
          if (
            res.state !== "running" &&
            res.probe?.state === "signed_in" &&
            cliLoginRetriedRef.current !== sessionId
          ) {
            cliLoginRetriedRef.current = sessionId;
            const row = cliScanRows.find((c) => c.cli_id === res.cli_id);
            act({ type: "ui/toast", text: "Signed in. Re-running the connection test." });
            if (row) void testCliRow(row);
            activeCliModels.refresh();
            void runCliScan();
          }
        } catch {
          // Transient bridge errors: keep polling until the session ends.
        }
      })();
    }, 400);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cliLoginPanel?.sessionId, cliLoginPanel?.state, cliLoginPanel?.offset]);

  const activeCliRow =
    savedCliRows.find((c) => c.active) ??
    savedCliRows.find((c) => c.saved) ??
    savedCliRows[0] ??
    null;

  const activeCliModels = useCliModels({
    cliId: activeCliRow?.supported ? activeCliRow.cli_id : null,
    customPath: activeCliRow ? customPaths[activeCliRow.cli_id] : undefined,
    enabled:
      section === "models" &&
      providerTab === "local-cli" &&
      Boolean(activeCliRow?.supported),
  });

  const removeCliRow = async (cli: CliScanRow) => {
    const engineId = cli.engine_id ?? `cli-${cli.cli_id}`;
    setCliActionBusy(cli.cli_id);
    try {
      await engineConfigDelete({ engine_id: engineId });
      notifyEnginesChanged();
      await runCliScan();
      act({ type: "ui/toast", text: `Removed ${cli.name} from Crevv` });
    } catch (err) {
      act({ type: "ui/toast", text: err instanceof Error ? err.message : "Failed to remove CLI from Crevv" });
    } finally {
      setCliActionBusy(null);
    }
  };

  // CV-129: explicit per-CLI key. Saved encrypted locally, passed only to
  // this CLI at spawn; removing it returns the CLI to its own sign-in.
  const saveCliKey = async (cli: CliScanRow) => {
    const draft = cliKeyDrafts[cli.cli_id] ?? { env: "", key: "", passphrase: "" };
    const engineId = cli.engine_id ?? `cli-${cli.cli_id}`;
    if (!draft.key.trim()) {
      act({ type: "ui/toast", text: `Enter a key for ${cli.name} first` });
      return;
    }
    if (!draft.passphrase.trim()) {
      act({ type: "ui/toast", text: "Enter your local passphrase before saving the key" });
      return;
    }
    setCliActionBusy(cli.cli_id);
    try {
      await engineSecretSet({
        engine_id: engineId,
        key: draft.key,
        passphrase: draft.passphrase,
        ...(draft.env.trim() ? { env_name: draft.env.trim() } : {}),
      });
      setCliKeyDrafts((prev) => ({ ...prev, [cli.cli_id]: { env: "", key: "", passphrase: "" } }));
      notifyEnginesChanged();
      await runCliScan();
      act({ type: "ui/toast", text: `Saved key for ${cli.name} · stored locally` });
    } catch {
      act({ type: "ui/toast", text: `Could not save the key for ${cli.name}. Check the env name and local passphrase.` });
    } finally {
      setCliActionBusy(null);
    }
  };

  const removeCliKey = async (cli: CliScanRow) => {
    const engineId = cli.engine_id ?? `cli-${cli.cli_id}`;
    setCliActionBusy(cli.cli_id);
    try {
      await engineSecretDelete({ engine_id: engineId });
      notifyEnginesChanged();
      await runCliScan();
      act({ type: "ui/toast", text: `Removed key for ${cli.name} · back to its own sign-in` });
    } catch {
      act({ type: "ui/toast", text: `Could not remove the key for ${cli.name}` });
    } finally {
      setCliActionBusy(null);
    }
  };

  const unlockCliKey = async (cli: CliScanRow) => {
    const draft = cliKeyDrafts[cli.cli_id] ?? { env: "", key: "", passphrase: "" };
    const engineId = cli.engine_id ?? `cli-${cli.cli_id}`;
    if (!draft.passphrase.trim()) {
      act({ type: "ui/toast", text: "Enter your local passphrase to unlock" });
      return;
    }
    setCliActionBusy(cli.cli_id);
    try {
      await engineSecretUnlock({ engine_id: engineId, passphrase: draft.passphrase });
      setCliKeyDrafts((prev) => ({ ...prev, [cli.cli_id]: { ...draft, passphrase: "" } }));
      notifyEnginesChanged();
      await refreshEngines();
      act({ type: "ui/toast", text: `Unlocked key for ${cli.name}` });
    } catch {
      act({ type: "ui/toast", text: `Could not unlock the key for ${cli.name}. Check your local passphrase.` });
    } finally {
      setCliActionBusy(null);
    }
  };

  const copyInstallCommand = async (cli: CliScanRow) => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(cli.manual_command ?? cli.install_hint);
      }
    } catch {
      // Clipboard may be unavailable in headless environments.
    }
    // D7: copy is labelled as copy, never as install progress/success.
    act({
      type: "ui/toast",
      text: "Copied install command — Crevv did not install anything",
    });
  };

  const copyInstallDiagnostics = async () => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(
          JSON.stringify({ install: installPoll, scanMeta }, null, 2),
        );
      }
    } catch {}
    act({ type: "ui/toast", text: "Copied install diagnostics" });
  };

  // CV-140 inline confirm: exact argv/source/no-sudo before anything runs.
  const renderInstallConfirm = (cli: CliScanRow) => (
    <div
      className="card-subtle od-stack"
      style={{ "--od-gap": "6px", marginTop: "8px" } as CSSProperties}
      data-testid={`setCliInstallConfirm-${cli.cli_id}`}
    >
      <div style={{ fontSize: "12px" }}>
        Crevv will install <strong>{cli.name}</strong> by running:
      </div>
      <code
        style={{ fontFamily: "var(--font-mono)", fontSize: "11.5px", wordBreak: "break-all" }}
        data-testid={`setCliInstallArgv-${cli.cli_id}`}
      >
        {installConfirmCommand(cli)}
      </code>
      <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
        No sudo. Installs into {cli.install_prefix ?? "~/.local"}. npm
        lifecycle scripts from this package will run as your user.
      </div>
      <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }} data-testid={`setCliInstallPrereq-${cli.cli_id}`}>
        Detected node: {scanMeta.nodeVersion ?? "not found"} · npm:{" "}
        {scanMeta.npmVersion ?? "not found"}
        {cli.min_node ? ` · needs Node ${cli.min_node}+` : ""}
        {!scanMeta.nodeVersion || !scanMeta.npmVersion ? (
          <>
            {" "}· Install Node.js from{" "}
            <a href={NODEJS_DOWNLOAD_URL} target="_blank" rel="noreferrer">
              nodejs.org
            </a>
            , then Rescan. Crevv does not install Node.
          </>
        ) : null}
      </div>
      {cli.source_url ? (
        <div style={{ fontSize: "11.5px" }}>
          Source:{" "}
          <a href={cli.source_url} target="_blank" rel="noreferrer">
            {cli.source_url}
          </a>
        </div>
      ) : null}
      {cli.status === "found_not_launchable" ? (
        <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
          This reinstalls into {cli.install_prefix ?? "~/.local"} and may
          shadow the broken copy
          {cli.path ? ` at ${cli.path}` : ""}. If the broken copy still
          comes first in discovery order, the reinstall may not take
          effect until it is removed or fixed. Crevv will not delete it.
        </div>
      ) : null}
      <div className="od-row" style={{ gap: "8px" }}>
        <button
          type="button"
          className="pill-btn pill-dark pill-sm"
          data-testid={`setCliInstallConfirmBtn-${cli.cli_id}`}
          onClick={() => { void startCliInstall(cli); }}
        >
          Install
        </button>
        <button
          type="button"
          className="pill-btn pill-light pill-sm"
          data-testid={`setCliInstallCancelConfirm-${cli.cli_id}`}
          onClick={() => setInstallConfirmCliId(null)}
        >
          Cancel
        </button>
      </div>
    </div>
  );

  const renderManualPanel = (cli: CliScanRow) => (
    <div
      className="card-subtle od-stack"
      style={{ "--od-gap": "6px", marginTop: "8px" } as CSSProperties}
      data-testid={`setCliManualPanel-${cli.cli_id}`}
    >
      <div style={{ fontSize: "12px" }}>
        Crevv can't auto-install this one yet.
        {generationLabel(cli) ? ` ${generationLabel(cli)}.` : ""}
      </div>
      {cli.source_url ? (
        <div style={{ fontSize: "11.5px" }}>
          Official install source:{" "}
          <a href={cli.source_url} target="_blank" rel="noreferrer">
            {cli.source_url}
          </a>
        </div>
      ) : (
        <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
          {cli.install_hint}
        </div>
      )}
      {cli.manual_command ? (
        <code
          style={{ fontFamily: "var(--font-mono)", fontSize: "11.5px", wordBreak: "break-all" }}
          data-testid={`setCliManualCommand-${cli.cli_id}`}
        >
          {cli.manual_command}
        </code>
      ) : null}
      <div className="od-row" style={{ gap: "8px", flexWrap: "wrap" }}>
        <button
          type="button"
          className="pill-btn pill-light pill-sm"
          data-testid={`setCliManualCopy-${cli.cli_id}`}
          onClick={() => { void copyInstallCommand(cli); }}
        >
          Copy command
        </button>
        <button
          type="button"
          className="pill-btn pill-light pill-sm"
          data-testid={`setCliManualRescan-${cli.cli_id}`}
          onClick={() => { void runCliScan(undefined, true); }}
        >
          Rescan after installing
        </button>
      </div>
    </div>
  );

  // Install status: phase + elapsed + log tail, never fake percent.
  const renderInstallStatus = () => {
    if (!installPoll && !installStartError) return null;
    const poll = installPoll;
    const cli = poll
      ? cliScanRows.find((c) => c.cli_id === poll.cli_id)
      : undefined;
    const terminal = poll
      ? ["done", "failed", "cancelled"].includes(poll.phase)
      : true;
    return (
      <div
        className="card-subtle od-stack"
        style={{ "--od-gap": "6px", marginBottom: "10px" } as CSSProperties}
        data-testid="setCliInstallStatus"
      >
        {installStartError && !poll ? (
          <div style={{ fontSize: "12px" }} data-testid="setCliInstallError">
            {installStartError}
          </div>
        ) : null}
        {poll ? (
          <>
            <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
              <strong style={{ fontSize: "12.5px" }}>
                {cli?.name ?? poll.cli_id}: {installPhaseLabel(poll.phase)}
              </strong>
              <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
                {Math.round(poll.elapsed_ms / 1000)}s
              </span>
            </div>
            {poll.phase === "done" ? (
              <div style={{ fontSize: "12px" }} data-testid="setCliInstallDone">
                {poll.version ? `${poll.version} · ` : ""}
                {poll.path ?? ""} — Crevv did not switch your engine
                automatically.
                <div className="od-row" style={{ gap: "8px", marginTop: "6px", flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="pill-btn pill-dark pill-sm"
                    data-testid="setCliInstallUse"
                    disabled={!cli}
                    onClick={() => { if (cli) void activateCliRow(cli); }}
                  >
                    Use this CLI
                  </button>
                  <button
                    type="button"
                    className="pill-btn pill-light pill-sm"
                    data-testid="setCliInstallSignIn"
                    disabled={!cli || !cli.login_supported}
                    title={
                      cli?.login_supported
                        ? "Sign in here without leaving Crevv"
                        : (cli?.login_next_step ??
                          "No verified in-app sign-in for this CLI yet")
                    }
                    onClick={() => { if (cli) void startCliLogin(cli); }}
                  >
                    Sign in
                  </button>
                  <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
                    {cli?.login_supported
                      ? "Sign in here without leaving Crevv, or use a per-CLI API key."
                      : (cli?.login_next_step ??
                        "No verified in-app sign-in for this CLI yet; use a per-CLI API key.")}
                  </span>
                </div>
              </div>
            ) : null}
            {poll.phase === "failed" || poll.phase === "cancelled" ? (
              <div style={{ fontSize: "12px" }} data-testid="setCliInstallError">
                {installErrorSentence(poll)}
                {poll.error_kind === "verify_failed" && poll.expected_binary ? (
                  <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
                    Expected binary: {poll.expected_binary}
                    {poll.searched_dirs ? ` · Searched: ${poll.searched_dirs}` : ""}
                  </div>
                ) : null}
                <div className="od-row" style={{ gap: "8px", marginTop: "6px", flexWrap: "wrap" }}>
                  {cli && cli.install_capability === "auto_npm" ? (
                    <button
                      type="button"
                      className="pill-btn pill-dark pill-sm"
                      data-testid="setCliInstallRetry"
                      onClick={() => { void startCliInstall(cli); }}
                    >
                      Retry
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="pill-btn pill-light pill-sm"
                    data-testid="setCliInstallRescan"
                    onClick={() => { void runCliScan(undefined, true); }}
                  >
                    Rescan
                  </button>
                  <button
                    type="button"
                    className="pill-btn pill-light pill-sm"
                    data-testid="setCliInstallCopyDiagnostics"
                    onClick={() => { void copyInstallDiagnostics(); }}
                  >
                    Copy diagnostics
                  </button>
                </div>
              </div>
            ) : null}
            {!terminal ? (
              <div className="od-row" style={{ gap: "8px" }}>
                <button
                  type="button"
                  className="pill-btn pill-light pill-sm"
                  data-testid="setCliInstallCancel"
                  onClick={() => { void cancelCliInstall(); }}
                >
                  Cancel install
                </button>
              </div>
            ) : null}
            {poll.log_tail ? (
              <pre
                style={{
                  fontFamily: "var(--font-mono)",
                  fontSize: "11px",
                  whiteSpace: "pre-wrap",
                  maxHeight: "140px",
                  overflowY: "auto",
                  margin: 0,
                }}
                data-testid="setCliInstallLog"
              >
                {poll.log_tail}
              </pre>
            ) : null}
          </>
        ) : null}
      </div>
    );
  };

  // ---- Settings → Models: local-cli pane ----
  const localCliPane = () => {
    const qCli = (s.cliSearch ?? "").trim().toLowerCase();
    const agentRows = agentCliRows;
    const platformRows = cliScanRows.filter((c) => c.group === "platform");
    const savedClis = savedCliRows;
    const availableClis = agentRows.filter(
      (c) =>
        !c.saved &&
        c.status !== "installed" &&
        (!qCli || `${c.name} ${c.org} ${c.commands.join(" ")}`.toLowerCase().includes(qCli)),
    );
    return (
      <>
        <p className="section-sub" data-testid="setLocalCliModeHint" style={{ marginBottom: "10px" }}>
          Choose which CLI runs your prompts. Local CLIs use their own sign-in by default and never read Crevv API keys. You can optionally set a key for one CLI below; only that CLI receives it. {ENGINE_MODE_HINT}
        </p>
        {renderInstallStatus()}
        {(() => {
          const homeApi = apiEngineRows.find((e) => e.engine_id === store?.homeEngineId);
          return homeApi ? (
            <div className="prov-warn" data-testid="setLocalCliOverrideNote" style={{ marginBottom: "10px" }}>
              Home and Studio currently use API engine <strong>{engineDisplayName(homeApi)}</strong>. Your Active CLI stays selected here — pick it again in Home or Studio to switch back.
            </div>
          ) : null;
        })()}
        <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px", marginBottom: "10px" }}>
          <strong style={{ fontSize: "13px" }}>
            {cliScannedAt ? `Installed CLIs (${savedClis.length})` : "Installed CLIs"}
          </strong>
          <div className="od-cluster">
            {cliScanning ? (
              <span className="badge-pill badge-sky" data-testid="setCliScanning">Scanning…</span>
            ) : cliScannedAt ? (
              <span className="badge-pill badge-neutral" data-testid="setCliScannedAt">Scanned {cliScannedAt.slice(11, 19)}</span>
            ) : null}
            <button type="button" className="pill-btn pill-light pill-sm" data-testid="setCliRescan" disabled={cliScanning} onClick={() => { void runCliScan(undefined, true); }}><UiIcon name="refresh" size={12} /> Rescan</button>
          </div>
        </div>
        {cliScanError ? (
          <div className="prov-warn" data-testid="setCliScanError" style={{ marginBottom: "10px" }}>{cliScanError}</div>
        ) : null}
        <div className="od-stack" style={{ "--od-gap": "10px" } as CSSProperties} data-testid="setInstalledCliList">
          {savedClis.length ? savedClis.map((cli) => {
            const badge = cliStatusBadge(cli.status, cli);
            const active = activeCliRow?.cli_id === cli.cli_id;
            const versionLabel = cli.version ? cli.version : "Version unknown";
            const rawModel = cli.model?.trim() ?? "";
            const explicitModel =
              rawModel &&
              rawModel.toLowerCase() !== "cli default" &&
              rawModel.toLowerCase() !== "default"
                ? rawModel
                : "";
            const autoModelLabel = "Auto · model not reported";
            const currentModelLabel = explicitModel;
            const liveModels = active ? activeCliModels.models : [];
            const modelSource = active ? activeCliModels.source : "builtin";
            const modelsRefreshing = active ? activeCliModels.refreshing : false;
            const mergedModels = Array.from(
              new Set([
                "",
                ...liveModels,
                ...(modelSource === "cli" ? [] : (cli.builtin_models ?? [])),
                ...(explicitModel ? [explicitModel] : []),
              ]),
            );
            const modelQuery = (cliModelSearchById[cli.cli_id] ?? "").trim().toLowerCase();
            const filteredModels = modelQuery
              ? mergedModels.filter(
                  (m) =>
                    m === "" ||
                    m === currentModelLabel ||
                    m.toLowerCase().includes(modelQuery),
                )
              : mergedModels;
            const modelCount = modelSource === "cli" ? liveModels.length : 0;
            const modelLabel =
              modelSource === "cli"
                ? `MODEL · Live (${modelCount})`
                : modelsRefreshing
                  ? "MODEL · Refreshing…"
                  : (cli.builtin_models?.length ?? 0) > 0
                    ? "MODEL · Built-in list"
                    : "MODEL · Auto";
            const testState = cliTestStates[cli.cli_id] ?? { status: "untested" };
            const advOpen = Boolean(cliAdvancedOpen[cli.cli_id]);
            if (!active) {
              return (
                <button
                  type="button"
                  key={cli.cli_id}
                  className="cli-summary-row"
                  data-testid={`setCliSummary-${cli.cli_id}`}
                  disabled={cliActionBusy === cli.cli_id}
                  onClick={() => { void activateCliRow(cli); }}
                >
                  <span className="od-row" style={{ "--od-gap": "10px", minWidth: 0 } as CSSProperties}>
                    <CliLogoBox name={cli.name} size={28} />
                    <span className="od-cluster" style={{ "--od-gap": "8px", minWidth: 0 } as CSSProperties}>
                      <strong>{cli.name}</strong>
                      <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }} data-testid={`setCliVer-${cli.cli_id}`}>{versionLabel}</span>
                      {explicitModel ? (
                        <span style={{ fontSize: "11.5px", color: "var(--ink-subtle)" }} data-testid={`setCliSummaryModel-${cli.cli_id}`}>Model {explicitModel}</span>
                      ) : null}
                    </span>
                  </span>
                  <span className="badge-pill badge-neutral" data-testid={`setCliStatus-${cli.cli_id}`}>{badge.label}</span>
                </button>
              );
            }
            return (
              <div className="cli-provider-card selected" key={cli.cli_id} data-testid={`setCliCard-${cli.cli_id}`}>
                <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "10px" }}>
                  <div className="od-row" style={{ "--od-gap": "11px", minWidth: 0 } as CSSProperties}>
                    <span className="cli-logo-box" style={{ background: "var(--sky-accent)", color: "#0a0a0a" }}>{cli.name.slice(0, 1)}</span>
                    <div style={{ minWidth: 0 }}>
                      <div className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}>
                        <strong>{cli.name}</strong>
                        <span className="badge-pill badge-neutral">{cli.org}</span>
                        <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }} data-testid={`setCliVer-${cli.cli_id}`}>{versionLabel}</span>
                      </div>
                      {cli.reason ? (
                        <div style={{ fontSize: "11px", color: "var(--ink-subtle)" }}>{cli.reason}</div>
                      ) : null}
                      {generationLabel(cli) ? (
                        <div style={{ fontSize: "11px", color: "var(--ink-subtle)" }} data-testid={`setCliUnsupported-${cli.cli_id}`}>
                          {generationLabel(cli)}
                        </div>
                      ) : null}
                      {cli.custom_path_warning ? (
                        <div style={{ fontSize: "11px", color: "var(--ink-subtle)" }} data-testid={`setCliCustomWarning-${cli.cli_id}`}>
                          {cli.custom_path_warning} — scanned standard locations instead.
                        </div>
                      ) : null}
                      {cli.status === "found_not_launchable" &&
                      cli.install_capability === "auto_npm" ? (
                        <div className="od-row" style={{ gap: "8px", marginTop: "6px" }}>
                          <button
                            type="button"
                            className="pill-btn pill-dark pill-sm"
                            data-testid={`setCliReinstall-${cli.cli_id}`}
                            disabled={scanMeta.platformSupported === false}
                            onClick={() =>
                              setInstallConfirmCliId(
                                installConfirmCliId === cli.cli_id ? null : cli.cli_id,
                              )
                            }
                          >
                            Reinstall
                          </button>
                          <button
                            type="button"
                            className="pill-btn pill-light pill-sm"
                            data-testid={`setCliBrokenRescan-${cli.cli_id}`}
                            onClick={() => { void runCliScan(undefined, true); }}
                          >
                            Rescan
                          </button>
                        </div>
                      ) : null}
                      {installConfirmCliId === cli.cli_id
                        ? renderInstallConfirm(cli)
                        : null}
                    </div>
                  </div>
                  <div className="od-cluster">
                    <span className={`badge-pill ${badge.cls}`} data-testid={`setCliStatus-${cli.cli_id}`}>{badge.label}</span>
                    <span className="badge-pill badge-active" data-testid={`setCliActiveBadge-${cli.cli_id}`}>Active</span>
                    <button
                      type="button"
                      className="pill-btn pill-light pill-sm"
                      data-testid={`setCliTest-${cli.cli_id}`}
                      disabled={testState.status === "testing" || cliScanning}
                      onClick={() => { void testCliRow(cli); }}
                    >
                      Test
                    </button>
                    {cli.login_supported ? (
                      <button
                        type="button"
                        className="pill-btn pill-sky pill-sm"
                        data-testid={`setCliSignIn-${cli.cli_id}`}
                        disabled={cliLoginPanel?.cliId === cli.cli_id && cliLoginPanel.state === "running"}
                        onClick={() => { void startCliLogin(cli); }}
                      >
                        Sign in
                      </button>
                    ) : null}
                  </div>
                </div>
                {testState.status === "testing" ? (
                  <div className="cli-test-banner" data-testid={`setCliTestStatus-${cli.cli_id}`}>
                    Testing connection...
                  </div>
                ) : testState.status === "ok" ? (
                  <div className="cli-test-banner ok" data-testid={`setCliTestStatus-${cli.cli_id}`}>
                    {cli.name} replied in {testState.latencyMs ?? 0} ms — &apos;{testState.replyPreview ?? ""}&apos;
                  </div>
                ) : testState.status === "failed" ? (
                  <div className="cli-test-banner err" data-testid={`setCliTestStatus-${cli.cli_id}`}>
                    {cli.name} test failed: {testState.error ?? "Unknown error"}
                  </div>
                ) : null}
                {(() => {
                  const errLower = (testState.error ?? "").toLowerCase();
                  const statusLower = (cli.status ?? "").toLowerCase();
                  const needsAuth =
                    statusLower.includes("auth") ||
                    statusLower === "unauthenticated" ||
                    statusLower === "missing_auth" ||
                    errLower.includes("auth") ||
                    errLower.includes("login") ||
                    errLower.includes("sign in") ||
                    errLower.includes("signed in") ||
                    errLower.includes("credential");
                  if (!needsAuth) return null;
                  return (
                    <div
                      className="cli-test-banner err"
                      data-testid={`setCliAuthBanner-${cli.cli_id}`}
                      style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}
                    >
                      <span style={{ fontSize: "12px" }}>
                        {cli.login_supported
                          ? `Sign in required. Sign in here without leaving Crevv — ${cli.name} keeps its own credentials and Crevv never sees your password.`
                          : (cli.login_next_step ?? `${cli.name} has no verified in-app sign-in in Crevv yet.`)}
                      </span>
                      <span className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}>
                        {cli.login_supported ? (
                          <button
                            type="button"
                            className="pill-btn pill-sky pill-sm"
                            data-testid={`setCliAuthSignIn-${cli.cli_id}`}
                            onClick={() => { void startCliLogin(cli); }}
                          >
                            Sign in here
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="pill-btn pill-light pill-sm"
                          data-testid={`setCliRecheckAuth-${cli.cli_id}`}
                          disabled={testState.status === "testing" || cliScanning}
                          onClick={() => {
                            void testCliRow(cli);
                            activeCliModels.refresh();
                          }}
                        >
                          Re-check auth
                        </button>
                      </span>
                    </div>
                  );
                })()}
                {cliLoginPanel && cliLoginPanel.cliId === cli.cli_id ? (
                  <div
                    className="cli-test-banner"
                    data-testid={`setCliLoginPanel-${cli.cli_id}`}
                    style={{ display: "block", marginTop: "8px" }}
                  >
                    <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
                      <strong style={{ fontSize: "12px" }}>
                        {cli.name} sign-in
                        {cliLoginPanel.command ? (
                          <> · <code style={{ fontFamily: "var(--font-mono)" }}>{cliLoginPanel.command}</code></>
                        ) : null}
                      </strong>
                      <span className="badge-pill badge-neutral" data-testid={`setCliLoginState-${cli.cli_id}`}>
                        {cliLoginPanel.state === "running"
                          ? "Waiting for sign-in…"
                          : cliLoginPanel.probe
                            ? cliLoginPanel.probe.state.replace("_", " ")
                            : cliLoginPanel.state}
                      </span>
                    </div>
                    <p style={{ fontSize: "11.5px", margin: "6px 0" }}>
                      This runs {cli.name}&apos;s own sign-in. Your browser may open for OAuth.
                      Crevv does not store your password or codes.
                    </p>
                    {cliLoginPanel.error ? (
                      <div style={{ fontSize: "12px" }} data-testid={`setCliLoginError-${cli.cli_id}`}>{cliLoginPanel.error}</div>
                    ) : null}
                    {cliLoginPanel.nextStep ? (
                      <div style={{ fontSize: "12px" }} data-testid={`setCliLoginNextStep-${cli.cli_id}`}>{cliLoginPanel.nextStep}</div>
                    ) : null}
                    {cliLoginPanel.output ? (
                      <pre
                        data-testid={`setCliLoginOutput-${cli.cli_id}`}
                        style={{
                          fontFamily: "var(--font-mono)",
                          fontSize: "11.5px",
                          whiteSpace: "pre-wrap",
                          wordBreak: "break-word",
                          maxHeight: "220px",
                          overflowY: "auto",
                          margin: "6px 0",
                          userSelect: "text",
                        }}
                      >
                        {cliLoginPanel.output.split(/(https?:\/\/[^\s]+)/g).map((part, i) =>
                          /^https?:\/\//.test(part) ? (
                            <a
                              key={i}
                              href={part}
                              onClick={(e) => {
                                e.preventDefault();
                                void openExternalUrl(part).catch(() => {
                                  void navigator.clipboard?.writeText(part);
                                  act({ type: "ui/toast", text: "Link copied — open it in your browser to finish sign-in." });
                                });
                              }}
                            >
                              {part}
                            </a>
                          ) : (
                            part
                          ),
                        )}
                      </pre>
                    ) : cliLoginPanel.state === "running" ? (
                      <div style={{ fontSize: "12px" }}>Starting sign-in…</div>
                    ) : null}
                    {cliLoginPanel.probe ? (
                      <div style={{ fontSize: "12px" }} data-testid={`setCliLoginProbe-${cli.cli_id}`}>
                        {cliLoginPanel.probe.detail}
                        {cliLoginPanel.probe.state === "signed_in"
                          ? " Connection test re-ran automatically."
                          : ""}
                      </div>
                    ) : null}
                    {cliLoginPanel.state === "running" ? (
                      <div className="od-row" style={{ gap: "6px", flexWrap: "wrap", marginTop: "8px" }}>
                        <input
                          className="input"
                          style={{ flex: 1, minWidth: "180px", fontSize: "12px", padding: "6px 10px" }}
                          data-testid={`setCliLoginInput-${cli.cli_id}`}
                          aria-label={`Input for ${cli.name} sign-in`}
                          placeholder="Paste a code, or type a choice, then Send"
                          value={cliLoginInput}
                          onChange={(e) => setCliLoginInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") void sendCliLoginInput(cliLoginInput, true);
                          }}
                        />
                        <button
                          type="button"
                          className="pill-btn pill-sky pill-sm"
                          data-testid={`setCliLoginSend-${cli.cli_id}`}
                          onClick={() => { void sendCliLoginInput(cliLoginInput, true); }}
                        >
                          Send
                        </button>
                        <button type="button" className="pill-btn pill-light pill-sm" aria-label="Up arrow" onClick={() => { void sendCliLoginInput("\u001b[A", false); }}>↑</button>
                        <button type="button" className="pill-btn pill-light pill-sm" aria-label="Down arrow" onClick={() => { void sendCliLoginInput("\u001b[B", false); }}>↓</button>
                        <button type="button" className="pill-btn pill-light pill-sm" onClick={() => { void sendCliLoginInput("", true); }}>Enter</button>
                        <button
                          type="button"
                          className="pill-btn pill-light pill-sm"
                          data-testid={`setCliLoginCancel-${cli.cli_id}`}
                          onClick={() => { void cancelCliLogin(); }}
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <div className="od-row" style={{ gap: "6px", marginTop: "8px" }}>
                        <button
                          type="button"
                          className="pill-btn pill-light pill-sm"
                          data-testid={`setCliLoginClose-${cli.cli_id}`}
                          onClick={() => setCliLoginPanel(null)}
                        >
                          Close
                        </button>
                      </div>
                    )}
                  </div>
                ) : null}
                <div style={{ marginTop: "12px", maxWidth: "420px" }}>
                  <div className="od-row" style={{ justifyContent: "space-between", alignItems: "center", gap: "8px", marginBottom: "4px" }}>
                    <label className="field-label" htmlFor={`cliModel-${cli.cli_id}`} style={{ marginBottom: 0 }}>{modelLabel}</label>
                    {cli.supported ? (
                      <button
                        type="button"
                        className="pill-btn pill-light pill-sm"
                        data-testid={`setCliModelRefresh-${cli.cli_id}`}
                        disabled={modelsRefreshing}
                        onClick={() => activeCliModels.refresh()}
                      >
                        <UiIcon name="refresh" size={11} /> {modelsRefreshing ? "Loading…" : "Refresh"}
                      </button>
                    ) : null}
                  </div>
                  {mergedModels.length > 6 || modelQuery ? (
                    <input
                      type="search"
                      className="input"
                      data-testid={`setCliModelSearch-${cli.cli_id}`}
                      aria-label={`Search ${cli.name} models`}
                      placeholder={`Filter ${mergedModels.length - 1} models…`}
                      value={cliModelSearchById[cli.cli_id] ?? ""}
                      onChange={(e) =>
                        setCliModelSearchById((prev) => ({ ...prev, [cli.cli_id]: e.target.value }))
                      }
                      style={{ marginBottom: "6px", fontSize: "12px", padding: "6px 10px" }}
                    />
                  ) : null}
                  <DarkSelect
                    className="select"
                    id={`cliModel-${cli.cli_id}`}
                    value={currentModelLabel}
                    disabled={cliActionBusy === cli.cli_id}
                    data-testid={`setCliModel-${cli.cli_id}`}
                    onChange={(e) => { void saveCliModel(cli, e.target.value); }}
                  >
                    {filteredModels.map((m) => (
                      <option value={m} key={m || "__auto__"}>
                        {m ? m : autoModelLabel}
                      </option>
                    ))}
                  </DarkSelect>
                </div>
                {(() => {
                  const savedRow = engineRows.find(
                    (e) => e.engine_id === (cli.engine_id ?? `cli-${cli.cli_id}`),
                  );
                  const keyConfigured = Boolean(savedRow?.key_configured ?? cli.key_configured);
                  const keyLocked = savedRow?.key_locked;
                  const draft = cliKeyDrafts[cli.cli_id] ?? { env: "", key: "", passphrase: "" };
                  const setDraft = (patch: Partial<typeof draft>) =>
                    setCliKeyDrafts((prev) => ({ ...prev, [cli.cli_id]: { ...draft, ...patch } }));
                  return (
                    <div style={{ marginTop: "12px", maxWidth: "420px" }} data-testid={`setCliKeySection-${cli.cli_id}`}>
                      <div className="field-label" style={{ marginBottom: "4px" }}>CLI KEY (OPTIONAL)</div>
                      <div style={{ fontSize: "11.5px", color: "var(--ink-muted)", marginBottom: "6px" }} data-testid={`setCliKeyMode-${cli.cli_id}`}>
                        {cliKeyModeLabel({
                          key_configured: keyConfigured,
                          key_locked: keyLocked,
                          cli_key_env: savedRow?.cli_key_env ?? cli.cli_key_env ?? undefined,
                          cli_key_mask: savedRow?.cli_key_mask ?? cli.cli_key_mask ?? undefined,
                        })}
                        {keyConfigured
                          ? ". Only this CLI receives it; your API-provider keys are never passed to a CLI."
                          : ". Set a key only if this CLI should use one instead of its own sign-in."}
                      </div>
                      <div className="od-stack" style={{ "--od-gap": "6px" } as CSSProperties}>
                        <input
                          className="input"
                          data-testid={`setCliKeyEnv-${cli.cli_id}`}
                          aria-label={`Key env name for ${cli.name}`}
                          placeholder={savedRow?.suggested_key_env ?? cli.suggested_key_env ?? "CREVV_CLI_API_KEY"}
                          value={draft.env}
                          onChange={(e) => setDraft({ env: e.target.value })}
                          style={{ fontFamily: "var(--font-mono)", fontSize: "12px" }}
                        />
                        <input
                          className="input"
                          type="password"
                          data-testid={`setCliKeyInput-${cli.cli_id}`}
                          aria-label={`Key for ${cli.name}`}
                          placeholder={keyConfigured ? "Replace key" : "Paste key for this CLI"}
                          value={draft.key}
                          onChange={(e) => setDraft({ key: e.target.value })}
                          autoComplete="off"
                        />
                        <input
                          className="input"
                          type="password"
                          data-testid={`setCliKeyPassphrase-${cli.cli_id}`}
                          aria-label="Local passphrase"
                          placeholder="Local passphrase"
                          value={draft.passphrase}
                          onChange={(e) => setDraft({ passphrase: e.target.value })}
                          autoComplete="off"
                        />
                        <div className="od-row" style={{ gap: "8px", flexWrap: "wrap" }}>
                          <button
                            type="button"
                            className="pill-btn pill-light pill-sm"
                            data-testid={`setCliKeySave-${cli.cli_id}`}
                            disabled={cliActionBusy === cli.cli_id}
                            onClick={() => { void saveCliKey(cli); }}
                          >
                            Save CLI key
                          </button>
                          {keyConfigured && keyLocked ? (
                            <button
                              type="button"
                              className="pill-btn pill-light pill-sm"
                              data-testid={`setCliKeyUnlock-${cli.cli_id}`}
                              disabled={cliActionBusy === cli.cli_id}
                              onClick={() => { void unlockCliKey(cli); }}
                            >
                              Unlock
                            </button>
                          ) : null}
                          {keyConfigured ? (
                            <button
                              type="button"
                              className="pill-btn pill-danger pill-sm"
                              data-testid={`setCliKeyRemove-${cli.cli_id}`}
                              disabled={cliActionBusy === cli.cli_id}
                              onClick={() => { void removeCliKey(cli); }}
                            >
                              Remove key
                            </button>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  );
                })()}
                <button
                  type="button"
                  className="cli-advanced-toggle"
                  aria-expanded={advOpen}
                  data-testid={`setCliAdvancedToggle-${cli.cli_id}`}
                  onClick={() => setCliAdvancedOpen((prev) => ({ ...prev, [cli.cli_id]: !prev[cli.cli_id] }))}
                >
                  <span>{advOpen ? "▾" : "▸"} Advanced</span>
                </button>
                {advOpen ? (
                  <div className="cli-advanced-panel" data-testid={`setCliAdvancedPanel-${cli.cli_id}`}>
                    <div>
                      <label className="field-label" htmlFor={`cliCustomPath-${cli.cli_id}`}>Custom binary path (absolute)</label>
                      <input
                        className="input"
                        id={`cliCustomPath-${cli.cli_id}`}
                        data-testid={`setCliCustomPath-${cli.cli_id}`}
                        placeholder={cli.path ?? "/abs/path/to/binary"}
                        value={customPaths[cli.cli_id] ?? ""}
                        onChange={(e) => setCustomPaths((prev) => ({ ...prev, [cli.cli_id]: e.target.value }))}
                        style={{ fontFamily: "var(--font-mono)", fontSize: "12px" }}
                      />
                    </div>
                    <div className="od-row" style={{ gap: "8px", alignItems: "flex-end", flexWrap: "wrap" }}>
                      <div style={{ flex: 1, minWidth: "200px" }}>
                        <label className="field-label" htmlFor={`cliArgs-${cli.cli_id}`}>Extra CLI arguments (optional)</label>
                        <input
                          className="input"
                          id={`cliArgs-${cli.cli_id}`}
                          data-testid={`setCliArgs-${cli.cli_id}`}
                          placeholder="--thinking low"
                          value={customArgsDrafts[cli.cli_id] ?? (cli.custom_args ?? []).join(" ")}
                          onChange={(e) => setCustomArgsDrafts((prev) => ({ ...prev, [cli.cli_id]: e.target.value }))}
                          style={{ fontFamily: "var(--font-mono)", fontSize: "12px" }}
                        />
                      </div>
                      <button
                        type="button"
                        className="pill-btn pill-light pill-sm"
                        data-testid={`setCliArgsSave-${cli.cli_id}`}
                        disabled={cliActionBusy === cli.cli_id}
                        onClick={() => { void saveCliCustomArgs(cli); }}
                      >
                        Save args
                      </button>
                    </div>
                    {cli.saved ? (
                      <div className="od-row" style={{ justifyContent: "flex-end" }}>
                        <button
                          type="button"
                          className="pill-btn pill-danger pill-sm"
                          aria-label="Remove from Crevv"
                          data-testid={`setCliRemove-${cli.cli_id}`}
                          disabled={cliActionBusy === cli.cli_id}
                          onClick={() => { void removeCliRow(cli); }}
                        >
                          <UiIcon name="trash" size={12} /> Remove from Crevv
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          }) : (
            <div className="card-subtle section-sub" style={{ fontSize: "12px" }} data-testid="setNoInstalledClis">
              {cliScanning ? "Scanning this machine for installed CLIs… " : null}{(
                <span data-testid="setZeroCliGuidance">
                  No CLI found yet — you can still use Crevv. Option 1: click Install on
                  OpenCode (or Claude Code, Codex, Qwen Code) under Available CLIs below
                  and Crevv installs it for you. Option 2: use your own API key in the
                  API providers tab above. Option 3: add a CLI manually by pasting its
                  full path under Available CLIs below.
                </span>
              )}
            </div>
          )}
        </div>

        <button
          type="button"
          className="cli-provider-card od-row"
          style={{ justifyContent: "space-between", textAlign: "left", width: "100%", marginTop: "14px" }}
          data-testid="setAvailableClisToggle"
          aria-expanded={showAvailableClis}
          data-expanded={showAvailableClis ? "true" : "false"}
          onClick={() => setShowAvailableClis((v) => !v)}
        >
          <strong style={{ fontSize: "13px" }}>{showAvailableClis ? "▾" : "▸"} Available CLIs ({availableClis.length})</strong>
          <span className="badge-pill badge-neutral">{showAvailableClis ? "Hide" : "Browse"}</span>
        </button>
        {showAvailableClis ? (
          <div className="card-subtle od-stack" style={{ "--od-gap": "10px", marginTop: "10px" } as CSSProperties}>
            <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
              <button type="button" className="pill-btn pill-dark pill-sm" data-testid="setCliScanMachine" disabled={cliScanning} onClick={() => { void runCliScan(); }}>
                <UiIcon name="refresh" size={12} /> {cliScanning ? "Scanning…" : "Scan machine"}
              </button>
              <span style={{ fontSize: "11px", color: "var(--ink-subtle)" }}>
                Auto-scanned on this machine. Click Install and Crevv installs
                supported CLIs for you — no terminal needed.
              </span>
            </div>
            <input className="input" id="settingsCliSearchInput" type="search" placeholder="Filter CLIs..." value={s.cliSearch ?? ""} data-testid="setCliSearch" onChange={(e) => act({ type: "settings/setCliSearch", text: e.target.value })} />
            <div className="cli-avail-grid" id="settingsAvailCliList">
              {availableClis.map((c) => {
                const badge = cliStatusBadge(c.status, c);
                return (
                  <div className="cli-avail-card" key={c.cli_id} data-testid={`setAvailCli-${c.cli_id}`}>
                    <div className="od-row" style={{ "--od-gap": "9px", justifyContent: "space-between" } as CSSProperties}>
                      <div className="od-row" style={{ "--od-gap": "9px", minWidth: 0 } as CSSProperties}>
                        <CliLogoBox name={c.name} size={26} />
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: "12.5px", fontWeight: 700 }}>{c.name}</div>
                          <div style={{ fontSize: "11px", color: "var(--ink-muted)" }}>{c.org}</div>
                        </div>
                      </div>
                      <span className={`badge-pill ${badge.cls}`} data-testid={`setCliStatus-${c.cli_id}`}>{badge.label}</span>
                    </div>
                    <div className="path-pill">
                      {c.reason ?? (c.commands.length ? `${c.name} (${c.commands.join(", ")}) was not found.` : "No CLI command configured")}
                    </div>
                    {generationLabel(c) ? (
                      <div style={{ fontSize: "11px", color: "var(--ink-subtle)" }} data-testid={`setCliUnsupported-${c.cli_id}`}>
                        {generationLabel(c)}
                      </div>
                    ) : null}
                    {c.custom_path_warning ? (
                      <div style={{ fontSize: "11px", color: "var(--ink-subtle)" }} data-testid={`setCliCustomWarning-${c.cli_id}`}>
                        {c.custom_path_warning} — scanned standard locations instead.
                      </div>
                    ) : null}
                    <input
                      className="input"
                      data-testid={`setCliCustomPath-${c.cli_id}`}
                      placeholder="Custom absolute path (optional)"
                      value={customPaths[c.cli_id] ?? ""}
                      onChange={(e) => setCustomPaths((prev) => ({ ...prev, [c.cli_id]: e.target.value }))}
                      style={{ fontFamily: "var(--font-mono)", fontSize: "11px", padding: "5px 8px" }}
                    />
                    <div className="od-row" style={{ justifyContent: "space-between" }}>
                      <button type="button" className="pill-btn pill-light pill-sm" aria-label="Copy install command" data-testid={`setCliCopy-${c.cli_id}`} onClick={() => { void copyInstallCommand(c); }}><UiIcon name="copy" size={12} /></button>
                      {c.status === "installed" ? (
                        <button
                          type="button"
                          className="pill-btn pill-light pill-sm"
                          data-testid={`setCliInstall-${c.cli_id}`}
                          onClick={() => { void activateCliRow(c); }}
                        >
                          Use
                        </button>
                      ) : c.install_capability === "auto_npm" ? (
                        <button
                          type="button"
                          className="pill-btn pill-dark pill-sm"
                          data-testid={`setCliInstall-${c.cli_id}`}
                          disabled={scanMeta.platformSupported === false}
                          title={scanMeta.platformSupported === false ? "Click-to-install is available on macOS first" : undefined}
                          onClick={() => {
                            setManualCliId(null);
                            setInstallConfirmCliId(
                              installConfirmCliId === c.cli_id ? null : c.cli_id,
                            );
                          }}
                        >
                          {scanMeta.platformSupported === false
                            ? "Auto-install on macOS only"
                            : c.status === "found_not_launchable"
                              ? "Reinstall"
                              : "Install"}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="pill-btn pill-light pill-sm"
                          data-testid={`setCliInstall-${c.cli_id}`}
                          onClick={() => {
                            setInstallConfirmCliId(null);
                            setManualCliId(manualCliId === c.cli_id ? null : c.cli_id);
                          }}
                        >
                          Install manually
                        </button>
                      )}
                    </div>
                    {installConfirmCliId === c.cli_id ? renderInstallConfirm(c) : null}
                    {manualCliId === c.cli_id ? renderManualPanel(c) : null}
                  </div>
                );
              })}
            </div>
            <div style={{ fontSize: "11px", color: "var(--ink-subtle)" }}>Crevv scans your login-shell PATH, process PATH and standard install directories. Auto-install uses the vendor's official npm package into ~/.local with no sudo; other CLIs are labelled manual install. Crevv never creates an account for you.</div>
          </div>
        ) : null}

        <div className="card-subtle od-stack" style={{ "--od-gap": "10px", marginTop: "14px" } as CSSProperties}>
          <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
            <div>
              <strong style={{ fontSize: "13px" }}>Platform CLIs</strong>
              <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>Platform integrations for single destinations. Connect any supported channel from Persona.</div>
            </div>
          </div>
          {(platformRows.length ? platformRows : (s.platformClis || []).map((pc) => ({
            cli_id: pc.id,
            name: pc.name,
            commands: [],
            group: "platform" as const,
            org: PLATFORM_NAME[pc.destination] ?? pc.destination,
            install_hint: pc.note,
            destination: pc.destination,
            status: "not_found" as const,
            path: null,
            source: null,
            saved: false,
            engine_id: null,
            reason: pc.note,
            version: null,
          }))).map((pc) => {
            const dest = pc.destination ?? "x";
            const badge = cliStatusBadge(pc.status, pc as CliScanRow);
            const isConnectable = isPlatformLiveConnectable(dest);
            return (
              <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px", background: "var(--ground-subtle)", padding: "9px 11px", borderRadius: "10px", border: "1px solid var(--rule-light)" }} key={pc.cli_id}>
                <div className="od-row" style={{ "--od-gap": "9px" } as CSSProperties}>
                  <PlatformMark id={dest} size={12} />
                  <div>
                    <div className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}>
                      <strong style={{ fontSize: "12.5px" }}>{pc.name}</strong>
                      <span className="badge-pill badge-neutral">Platform CLI</span>
                      {!isConnectable ? <span className="badge-pill badge-soon">Coming soon</span> : null}
                    </div>
                    <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
                      → {PLATFORM_NAME[dest] ?? dest}{pc.version ? ` · ${pc.version}` : ""}{pc.path ? ` · ${pc.path}` : ""}
                    </div>
                  </div>
                </div>
                <div className="od-cluster">
                  <span className={`badge-pill ${badge.cls}`}>{badge.label}</span>
                  <button type="button" className="pill-btn pill-light pill-sm" onClick={() => { void copyInstallCommand(pc); }}>Install info</button>
                </div>
              </div>
            );
          })}
          <div style={{ fontSize: "11px", color: "var(--ink-subtle)" }}>Manage connected channels and credentials from Persona. Channels without a shipped adapter are marked Coming soon.</div>
        </div>

        <div className="card-subtle od-stack" style={{ "--od-gap": "6px", marginTop: "14px" } as CSSProperties}>
          <strong style={{ fontSize: "13px" }}>▾ Memory model</strong>
          <label className="field-label" htmlFor="memoryModelSelect">Memory model</label>
          <DarkSelect className="select" id="memoryModelSelect" defaultValue={s.memoryModel}>
            {["Same as chat (antigravity)", "Same as chat (crevv)", "claude-sonnet-4-5", "deepseek-v4.1-flash", "gpt-5.2"].map((m) => <option value={m} key={m}>{m}</option>)}
          </DarkSelect>
          <span style={{ fontSize: "11px", color: "var(--ink-subtle)" }}>Optional. Uses the selected Local CLI when supported; choose a model only to override the default.</span>
        </div>

        <div style={{ background: "#0a0a0a", border: "1px solid var(--rule-light)", color: "#e8e8e8", borderRadius: "12px", padding: "14px", fontFamily: "var(--font-mono)", fontSize: "12px", lineHeight: 1.6, marginTop: "14px" }}>
          <div style={{ fontSize: "11px", color: "#9ca3af", marginBottom: "6px" }} data-testid="setCliConsoleNote">
            Command preview only — this panel does not execute shell commands.
          </div>
          <div style={{ maxHeight: "110px", overflowY: "auto", marginBottom: "10px" }} id="settingsCliConsoleLog">
            {((s as { cliLogs?: string[] }).cliLogs ?? []).map((line, i) => <div key={i}>&gt; {line}</div>)}
            {s.rescanMessage ? <div data-testid="setCliConsoleStatus">&gt; [preview only] {s.rescanMessage}</div> : null}
          </div>
          <div className="od-row">
            <input id="settingsCliCmdInput" type="text" value={cliCmdDraft} onChange={(e) => setCliCmdDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && cliCmdDraft.trim()) { act({ type: "settings/cliAction", cliId: "cli-console", action: "run", value: cliCmdDraft.trim() }); setCliCmdDraft(""); } }} placeholder="Preview only (does not execute shell commands)" style={{ flex: 1, background: "rgba(255,255,255,0.08)", border: "1px solid rgba(255,255,255,0.16)", borderRadius: "8px", padding: "7px 10px", color: "#fff", fontFamily: "var(--font-mono)", fontSize: "12px" }} data-testid="setCliCmdInput" />
            <button type="button" className="pill-btn pill-sky pill-sm" data-testid="setCliRunBtn" onClick={() => { if (cliCmdDraft.trim()) { act({ type: "settings/cliAction", cliId: "cli-console", action: "run", value: cliCmdDraft.trim() }); setCliCmdDraft(""); } }}>Run</button>
          </div>
        </div>
      </>
    );
  };

  // ---- Settings → Models: api-providers pane (driven strictly by engine.list) ----
  const apiProvidersPane = () => {
    const sel = s.selectedProviderId || "anthropic";
    const p = providerFor(sel);
    const d = providerDraftFor(s, sel);
    const savedEngine = apiEngineRows.find((e) => e.engine_id === `byok-${sel}` || e.engine_id === sel);
    const hasKey = Boolean(savedEngine?.key_configured);
    // CV-141: keyless local provider — models only from the live probe.
    const keylessLocal = Boolean(p.keyless);
    const probedModels = ollamaProbe?.models ?? [];
    const savedModel = savedEngine?.model?.trim() ?? "";
    const models = keylessLocal
      ? Array.from(new Set([...probedModels, ...(savedModel ? [savedModel] : [])]))
      : p.models && p.models.length ? p.models : ["custom-model"];
    const selectedOllamaModel =
      ollamaModel && models.includes(ollamaModel)
        ? ollamaModel
        : savedModel && models.includes(savedModel)
          ? savedModel
          : (probedModels[0] ?? "");
    return (
      <>
        <p className="section-sub" data-testid="setApiProvidersModeHint" style={{ marginBottom: "10px" }}>
          {ENGINE_MODE_HINT} Media generation uses its own provider keys in Media defaults.
        </p>
        <div className="prov-chip-grid">
          {BYOK_PROVIDERS.map((x) => {
            const dotOn = apiEngineRows.some(
              (e) =>
                (e.engine_id === `byok-${x.id}` || e.engine_id === x.id) &&
                (x.keyless ? true : e.key_configured),
            );
            return (
              <button
                type="button"
                className={`prov-chip${x.id === sel ? " active" : ""}`}
                key={x.id}
                data-testid={`setProviderChip-${x.id}`}
                onClick={() => {
                  setProviderTab("api-providers");
                  setProviderApiKeyDraft("");
                  setProviderPassphrase("");
                  act({ type: "settings/setProvider", providerId: x.id, patch: {} });
                }}
              >
                {x.label}
                {dotOn ? <span className="prov-chip-dot" data-testid={`setProviderDot-${x.id}`} /> : null}
              </button>
            );
          })}
        </div>

        <div className="cli-provider-card od-stack" style={{ "--od-gap": "12px" } as CSSProperties}>
          <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
            <div className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}>
              <strong style={{ fontSize: "14px" }}>{keylessLocal ? p.label : `${p.label} API`}</strong>
              <span className="badge-pill badge-neutral" title="Endpoint type">{keylessLocal ? "Local · OpenAI-compatible" : "OpenAI-compatible"}</span>
            </div>
            <span className={`badge-pill ${hasKey || (keylessLocal && savedEngine) ? "badge-active" : "badge-neutral"}`} data-testid="setProviderKeyBadge">
              {keylessLocal
                ? savedEngine
                  ? "Saved · No key needed"
                  : "No key needed"
                : hasKey ? (savedEngine?.key_locked === true ? "Key saved on this device · Unlock required" : savedEngine?.key_locked === false ? "Key saved on this device · Unlocked" : "Key saved on this device") : "Not configured yet"}
            </span>
          </div>
          <div className="prov-warn">
            {keylessLocal
              ? "Runs on this device — free and private, no API key. Crevv only lists models your local Ollama really has."
              : <>Complete the required fields to save this provider. Your current setup will remain active.{hasKey ? " A key for this provider is already on this device — saving again replaces it." : ""}</>}
          </div>

          <div>
            <label className="field-label" htmlFor="providerPresetSelect">Provider preset</label>
            <DarkSelect className="select" id="providerPresetSelect" value={(d as Record<string, string>).preset || sel} data-testid="setProviderPreset" onChange={(e) => act({ type: "settings/updateProviderDraft", providerId: sel, patch: { preset: e.target.value } })}>
              {BYOK_PROVIDERS.map((x) => <option value={x.id} key={x.id}>{x.preset}</option>)}
            </DarkSelect>
          </div>

          {keylessLocal ? (
            <div className="card-subtle od-stack" style={{ "--od-gap": "6px", padding: "11px 12px" } as CSSProperties} data-testid="setOllamaLocalStatus">
              <div className="od-row" style={{ justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
                <strong style={{ fontSize: "12.5px" }}>
                  {ollamaProbing
                    ? "Checking local Ollama…"
                    : ollamaProbe?.status === "running"
                      ? `Ollama is running · ${probedModels.length} model${probedModels.length === 1 ? "" : "s"} installed`
                      : ollamaProbe?.status === "no_models"
                        ? "Ollama is running · no chat models yet"
                        : "Ollama is not running"}
                </strong>
                <button type="button" className="pill-btn pill-outline pill-sm" data-testid="setOllamaLocalRefresh" disabled={ollamaProbing} onClick={() => void probeOllamaLocal()}>
                  {ollamaProbing ? "Checking…" : "Refresh"}
                </button>
              </div>
              <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
                {ollamaProbe?.guidance ??
                  "Crevv checks your local Ollama and lists only the models it really has. No API key is needed."}
                {ollamaProbe && ollamaProbe.embedding_only_count > 0
                  ? ` (${ollamaProbe.embedding_only_count} embedding-only model${ollamaProbe.embedding_only_count === 1 ? "" : "s"} not listed — they cannot chat.)`
                  : ""}
              </span>
            </div>
          ) : (
          <div>
            <label className="field-label" htmlFor="providerApiKey">API key <span className="req">*</span></label>
            <div className="od-row" style={{ gap: "8px", flexWrap: "wrap" }}>
              <input
                className="input"
                id="providerApiKey"
                type="password"
                placeholder={hasKey ? "Saved on this device — enter a new key to replace" : p.hint}
                value={providerApiKeyDraft}
                onChange={(e) => setProviderApiKeyDraft(e.target.value)}
                style={{ flex: 1, minWidth: "180px" }}
                autoComplete="off"
                spellCheck={false}
                aria-label="Your API key"
                data-testid="setProviderApiKey"
              />
              <button type="button" className="pill-btn pill-outline pill-sm" data-testid="setProviderGetKey" onClick={() => setShowGetKeyInfo((v) => !v)}>How to get a key</button>
            </div>
            {showGetKeyInfo ? (
              <div className="field-hint" data-testid="setProviderGetKeyInfo">
                Create an API key in your {p.label} account dashboard, then paste it above. Crevv does not open external links or request keys automatically.
              </div>
            ) : null}
            <div className="field-hint">Stored locally on this device (encrypted). Never revealed after saving.</div>
            <div className="od-row" style={{ gap: "8px", flexWrap: "wrap", marginTop: "6px" }}>
              <input className="input" id="providerPassphrase" type="password" placeholder="Local keyring passphrase" value={providerPassphrase} onChange={(e) => setProviderPassphrase(e.target.value)} aria-label="Local keyring passphrase" data-testid="setProviderPassphrase" style={{ flex: 1, minWidth: "180px" }} autoComplete="off" spellCheck={false} />
            </div>
            <div className="field-hint">Required to encrypt and store the key locally; never uploaded.</div>
          </div>
          )}

          <div>
            <label className="field-label" htmlFor="providerBaseUrl">Base URL <span className="req">*</span></label>
            <div className="od-row" style={{ gap: "8px", flexWrap: "wrap" }}>
              <input className="input" id="providerBaseUrl" type="text" value={(d as Record<string, string>).baseUrl ?? d.baseUrl} readOnly={!baseUrlUnlocked} onChange={(e) => patchDraft(sel, "baseUrl", e.target.value)} style={{ flex: 1, minWidth: "180px", fontFamily: "var(--font-mono)", fontSize: "12px" }} aria-label="Base URL" data-testid="setProviderBaseUrl" />
              <button type="button" className="pill-btn pill-light pill-sm" data-testid="setProviderBaseUrlUnlock" onClick={() => setBaseUrlUnlocked((v) => !v)}>Customize URL</button>
            </div>
            <div className="field-hint">Change this only if you use a proxy or compatible gateway.</div>
          </div>

          <div>
            <label className="field-label" htmlFor="providerMaxTokens">Max tokens (optional)</label>
            <input className="input" id="providerMaxTokens" type="number" value={(d as Record<string, string>).maxTokens ?? ""} onChange={(e) => act({ type: "settings/updateProviderDraft", providerId: sel, patch: { maxTokens: e.target.value } })} placeholder="64000" data-testid="setProviderMaxTokens" />
            <div className="field-hint">Maximum response length. Leave blank to use the model default.</div>
          </div>

          <div>
            <label className="field-label" htmlFor="providerModelSelect">Model <span className="req">*</span></label>
            <DarkSelect
              className="select"
              id="providerModelSelect"
              value={keylessLocal ? selectedOllamaModel : ((d as Record<string, string>).model ?? d.model)}
              data-testid="setProviderModel"
              disabled={keylessLocal && models.length === 0}
              onChange={(e) => {
                if (keylessLocal) setOllamaModel(e.target.value);
                patchDraft(sel, "model", e.target.value);
              }}
            >
              {keylessLocal && models.length === 0 ? (
                <option value="">No local models found</option>
              ) : (
                models.map((m) => (
                  <option value={m} key={m}>
                    {keylessLocal && savedModel === m && !probedModels.includes(m) ? `${m} (saved, not in local list)` : m}
                  </option>
                ))
              )}
            </DarkSelect>
            {keylessLocal ? (
              <div className="field-hint">Models installed in your local Ollama. Nothing is downloaded by Crevv.</div>
            ) : null}
          </div>

          <div className="card-subtle od-stack" style={{ "--od-gap": "6px", padding: "11px 12px" } as CSSProperties}>
            <strong style={{ fontSize: "12.5px" }}>▾ Memory model</strong>
            <label className="field-label" htmlFor="providerMemoryModelSelect">Memory model</label>
            <DarkSelect className="select" id="providerMemoryModelSelect" value={(d as Record<string, string>).memoryModel || d.memoryModel} data-testid="setProviderMemoryModel" onChange={(e) => act({ type: "settings/updateProviderDraft", providerId: sel, patch: { memoryModel: e.target.value } })}>
              <option value="same">Same as chat ({sel})</option>
              {models.map((m) => <option value={m} key={m}>{m}</option>)}
            </DarkSelect>
            <span style={{ fontSize: "11px", color: "var(--ink-subtle)" }}>Memory uses a separate model from chat. Defaults to your chat model.</span>
          </div>

          <div className="od-row" style={{ justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
            <span style={{ fontSize: "11px", color: "var(--ink-subtle)" }}>{keylessLocal ? "Free and private — generation stays on this device." : "No shared pool, no demo token. A blank key saves nothing."}</span>
            <div className="od-cluster">
              <span
                className={`badge-pill ${hasKey || (keylessLocal && savedEngine) ? "badge-active" : "badge-neutral"}`}
                data-testid="setProviderTest"
              >
                {keylessLocal ? (savedEngine ? "Saved · No key needed" : "No key needed") : hasKey ? "Key saved" : "No key saved"}
              </span>
              <button
                type="button"
                className="pill-btn pill-dark pill-sm"
                data-testid="setProviderSave"
                disabled={keylessLocal && !selectedOllamaModel}
                onClick={() => {
                  void saveApiProvider(
                    sel,
                    p.label,
                    keylessLocal
                      ? { baseUrl: d.baseUrl || p.baseUrl, model: selectedOllamaModel, secret: "" }
                      : { baseUrl: d.baseUrl, model: d.model, secret: providerApiKeyDraft },
                    providerPassphrase,
                    () => {
                      setProviderApiKeyDraft("");
                      setProviderPassphrase("");
                      void refreshEngines();
                    },
                    act,
                  );
                }}
              >
                {keylessLocal ? (savedEngine ? "Update Ollama (Local)" : "Save Ollama (Local)") : hasKey ? "Update provider" : "Save provider"}
              </button>
            </div>
          </div>
        </div>

        <div style={{ marginTop: "16px" }}>
          <div className="field-label">Saved on this device ({apiEngineRows.length})</div>
          <div className="od-stack" style={{ "--od-gap": "8px" } as CSSProperties} data-testid="setSavedApiEngines">
            {apiEngineRows.length ? apiEngineRows.map((eng) => (
              <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px", background: "var(--ground-subtle)", padding: "9px 11px", borderRadius: "10px", border: "1px solid var(--rule-light)" }} key={eng.engine_id} data-testid={`setSavedApiRow-${eng.engine_id}`}>
                <div style={{ minWidth: 0 }}>
                  <div className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}>
                    <strong style={{ fontSize: "12.5px" }}>{eng.keyless ? eng.name : eng.engine_id}</strong>
                    <span className={`badge-pill ${eng.key_configured || eng.keyless ? "badge-active" : "badge-neutral"}`}>
                      {eng.keyless ? "No key needed · Local" : eng.key_configured ? "Saved on this device" : "No key saved"}
                    </span>
                  </div>
                  <div style={{ fontFamily: "var(--font-mono)", fontSize: "11.5px", color: "var(--ink-muted)", marginTop: "2px" }}>
                    {eng.keyless ? `${eng.base_url ?? eng.name}${eng.model ? ` · ${eng.model}` : ""}` : `${eng.name}${eng.model ? ` · ${eng.model}` : ""}`}
                  </div>
                </div>
                <div className="od-cluster">
                  <span
                    className={`badge-pill ${eng.key_configured || eng.keyless ? "badge-active" : "badge-neutral"}`}
                    data-testid={`setKeyTest-${eng.engine_id}`}
                  >
                    {apiKeyStatusLabel(eng)}
                  </span>
                  <button
                    type="button"
                    className="pill-btn pill-danger pill-sm"
                    data-testid={`setKeyRemove-${eng.engine_id}`}
                    onClick={() => {
                      void (async () => {
                        try {
                          await engineConfigDelete({ engine_id: eng.engine_id });
                          notifyEnginesChanged();
                          await refreshEngines();
                          act({ type: "ui/toast", text: `Removed ${eng.engine_id}` });
                        } catch {
                          act({ type: "ui/toast", text: "Failed to remove provider" });
                        }
                      })();
                    }}
                  >
                    Remove
                  </button>
                </div>
              </div>
            )) : (
              <div className="card-subtle section-sub" style={{ fontSize: "12px" }}>
                No keys yet. Pick a provider above and paste your own key.
              </div>
            )}
          </div>
          <div style={{ fontSize: "11px", color: "var(--ink-subtle)", marginTop: "8px" }}><UiIcon name="lock" size={10} /> Keys stay on this device.</div>
        </div>
      </>
    );
  };

  // ---- Settings → Media pane（原型 buildMediaProvidersPaneHtml L6955-7062）----
  const mediaPane = () => {
    const musicProvider = {
      id: "suno",
      name: "Suno",
      sub: "Music generation",
      kinds: ["music"],
      cfg: "BYOK",
      base: "",
      models: ["suno-v4"],
    };
    const allMediaProviders = MEDIA_PROVIDERS.some((x) => x.id === "suno")
      ? MEDIA_PROVIDERS
      : [...MEDIA_PROVIDERS, musicProvider];
    const remainingComingSoon = MEDIA_COMING_SOON.filter((cs) => cs.id !== "suno");
    const sel = s.selectedMediaProviderId || allMediaProviders[0].id;
    const m = allMediaProviders.find((x) => x.id === sel) ?? allMediaProviders[0];
    const mediaConfigs = s.mediaConfigs ?? {};
    const forms = mediaProviderForms(m.kinds ?? []);
    const providerForm = mediaSelectedForm && forms.includes(mediaSelectedForm) ? mediaSelectedForm : forms[0];
    const slotId = mediaSlotId(sel, providerForm, forms);
    const savedCfg = mediaConfigs[slotId];
    const cfg = savedCfg;
    const configuredCount = Object.values(mediaConfigs).filter((c) => c.configured).length;
    const formDisplayLabel = (f: "image" | "video" | "audio" | "music") =>
      f === "image" ? "Image" : f === "video" ? "Video" : f === "audio" ? "Audio" : "Music";
    const handleSaveMedia = async () => {
      setMediaError(null);
      const key = mediaDraft.apiKey ?? "";
      const baseUrl = (mediaDraft.baseUrl ?? savedCfg?.base_url ?? m.base).trim();
      const model = (mediaDraft.model ?? savedCfg?.model ?? "").trim();
      if (!baseUrl) {
        const msg = providerForm === "music"
          ? "Enter a Base URL before saving (music providers require a compatible gateway URL)"
          : "Enter a Base URL before saving";
        setMediaError(msg);
        act({ type: "ui/toast", text: msg });
        return;
      }
      if (!engineEndpointAllowed(baseUrl)) {
        const msg = "Endpoint rejected by security check: only HTTPS or local loopback HTTP is allowed";
        setMediaError(msg);
        act({ type: "ui/toast", text: msg });
        return;
      }
      if (key && !mediaPassphrase.trim()) {
        const msg = "Enter your local keyring passphrase before saving the key";
        setMediaError(msg);
        act({ type: "ui/toast", text: msg });
        return;
      }
      setMediaSaving(true);
      try {
        const existingMask = savedCfg?.key_mask ?? "";
        await mediaProviderSave({
          provider_id: slotId,
          form: providerForm,
          name: m.name,
          base_url: baseUrl,
          model,
          key_mask: existingMask,
        });
        let finalMask = existingMask;
        if (key) {
          const secRes = await mediaSecretSet({
            provider_id: slotId,
            key,
            passphrase: mediaPassphrase,
          });
          finalMask = secRes?.key_mask || `••••${key.slice(-4)}`;
        }
        const nextConfigs = {
          ...mediaConfigs,
          [slotId]: {
            provider_id: slotId,
            form: providerForm,
            name: m.name,
            configured: true,
            key_mask: finalMask,
            base_url: baseUrl,
            model,
          },
        };
        act({
          type: "settings/setMediaProvider",
          patch: {
            selectedMediaProviderId: sel,
            showMediaDefaults: true,
            mediaConfigured: true,
            mediaKeyMask: finalMask,
            mediaBaseUrl: baseUrl,
            mediaModel: model,
            mediaConfigs: nextConfigs,
          },
        });
        setMediaDraft((d) => ({ ...d, apiKey: "" }));
        setMediaPassphrase("");
        act({
          type: "ui/toast",
          text: key ? `Saved ${m.name} (${formDisplayLabel(providerForm)}) · key stored locally` : `Saved ${m.name} (${formDisplayLabel(providerForm)})`,
        });
      } catch (err) {
        const msg = sanitizeMediaSaveError(err, key, mediaPassphrase);
        setMediaError(msg);
        act({ type: "ui/toast", text: msg });
      } finally {
        setMediaSaving(false);
      }
    };
    return (
      <>
        <div className="od-row" style={{ justifyContent: "space-between", alignItems: "flex-start", gap: "12px", flexWrap: "wrap" }}>
          <div>
            <h2 style={{ fontSize: "17.5px", fontWeight: 700, marginBottom: "6px" }}>Media providers</h2>
            <p className="section-sub" style={{ margin: 0 }}>Connect providers for image, video, audio, music, and search.</p>
          </div>
          <button type="button" className="pill-btn pill-light pill-sm"><UiIcon name="refresh" size={12} /> Refresh providers</button>
        </div>

        <div className="media-prov-row">
          <span className="media-prov-label">Providers</span>
          <div className="prov-chip-grid" style={{ marginBottom: 0, flex: 1, minWidth: 0 }}>
            {allMediaProviders.map((x) => {
              const xForms = mediaProviderForms(x.kinds ?? []);
              const chipSaved =
                xForms.some((f) => mediaConfigs[mediaSlotId(x.id, f, xForms)]?.configured);
              return (
                <button type="button" className={`prov-chip${x.id === sel ? " active" : ""}`} key={x.id} data-testid={`setMediaProviderChip-${x.id}`} onClick={() => {
                  const nextForm = xForms[0];
                  const nextSlot = mediaSlotId(x.id, nextForm, xForms);
                  const nextCfg = mediaConfigs[nextSlot];
                  setMediaSelectedForm(nextForm);
                  setMediaError(null);
                  setMediaPassphrase("");
                  act({
                    type: "settings/setMediaProvider",
                    patch: {
                      selectedMediaProviderId: x.id,
                      mediaConfigured: Boolean(nextCfg?.configured),
                      mediaKeyMask: nextCfg?.key_mask ?? "",
                      mediaBaseUrl: nextCfg?.base_url ?? "",
                      mediaModel: nextCfg?.model ?? "",
                    },
                  });
                  setMediaDraft({
                    apiKey: "",
                    baseUrl: nextCfg?.base_url ?? x.base,
                    model: nextCfg?.model ?? "",
                  });
                }}>
                  <span className="media-chip-avatar">{x.name.slice(0, 1)}</span>
                  {x.name}
                  {chipSaved ? <span className="media-chip-saved" title="Configured on this device" /> : null}
                </button>
              );
            })}
          </div>
        </div>

        <div className="cli-provider-card od-stack" style={{ "--od-gap": "13px" } as CSSProperties}>
          <div className="od-row" style={{ justifyContent: "space-between", alignItems: "flex-start", gap: "10px", flexWrap: "wrap" }}>
            <div>
              <strong style={{ fontSize: "15px", display: "block" }}>{m.name}</strong>
              <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>{m.sub}</span>
            </div>
            <span className={`badge-pill ${cfg ? "badge-active" : "badge-sky"}`} title="Modalities and configuration type">{m.kinds.join(" · ")} · {m.cfg}</span>
          </div>

          {forms.length > 1 ? (
            <div className="od-cluster" style={{ "--od-gap": "6px", alignItems: "center" } as CSSProperties} data-testid="setMediaFormTabs">
              <span className="field-label" style={{ margin: 0 }}>Form slot</span>
              {forms.map((f) => {
                const fSlot = mediaSlotId(sel, f, forms);
                const fSaved = Boolean(mediaConfigs[fSlot]?.configured);
                return (
                  <button
                    key={f}
                    type="button"
                    className={`pill-btn pill-sm ${providerForm === f ? "pill-dark" : "pill-light"}`}
                    data-testid={`setMediaForm-${f}`}
                    onClick={() => {
                      const nextCfg = mediaConfigs[fSlot];
                      setMediaSelectedForm(f);
                      setMediaError(null);
                      setMediaPassphrase("");
                      setMediaDraft({
                        apiKey: "",
                        baseUrl: nextCfg?.base_url ?? m.base,
                        model: nextCfg?.model ?? "",
                      });
                    }}
                  >
                    {formDisplayLabel(f)}{fSaved ? " ●" : ""}
                  </button>
                );
              })}
            </div>
          ) : null}

          <div>
            <label className="field-label" htmlFor="mediaApiKey">API key <span className="req">*</span></label>
            <div className="key-field">
              <input className="input" id="mediaApiKey" type={mediaKeyShown ? "text" : "password"} placeholder="Paste API key" value={mediaDraft.apiKey ?? ""} onChange={(e) => setMediaDraft((d) => ({ ...d, apiKey: e.target.value }))} style={{ paddingRight: "38px" }} autoComplete="off" spellCheck={false} aria-label={`${m.name} API key`} data-testid="setMediaApiKey" />
              <button type="button" className="key-eye" id="mediaKeyShowBtn" aria-label="Show key" data-testid="setMediaKeyShow" onClick={() => setMediaKeyShown((v) => !v)}><UiIcon name="eye" size={14} /></button>
            </div>
            <div className="field-hint">{savedCfg?.key_mask ? `A key for ${m.name} (${formDisplayLabel(providerForm)}) is already on this device (${savedCfg.key_mask}) — saving again replaces it.` : cfg && "mask" in cfg ? `A key for ${m.name} is already on this device (${cfg.mask}) — saving again replaces it.` : "Stored encrypted on this device."}</div>
            <div className="od-row" style={{ gap: "8px", flexWrap: "wrap", marginTop: "6px" }}>
              <input
                className="input"
                id="mediaPassphrase"
                type="password"
                placeholder="Local keyring passphrase"
                value={mediaPassphrase}
                onChange={(e) => setMediaPassphrase(e.target.value)}
                aria-label="Local keyring passphrase"
                data-testid="setMediaPassphrase"
                style={{ flex: 1, minWidth: "180px" }}
                autoComplete="off"
                spellCheck={false}
              />
            </div>
            <div className="field-hint">Required to encrypt and store the key locally; never uploaded.</div>
          </div>

          <div>
            <label className="field-label" htmlFor="mediaBaseUrl">Base URL <span className="req">*</span></label>
            <input className="input" id="mediaBaseUrl" type="text" value={mediaDraft.baseUrl ?? savedCfg?.base_url ?? m.base} onChange={(e) => setMediaDraft((d) => ({ ...d, baseUrl: e.target.value }))} style={{ fontFamily: "var(--font-mono)", fontSize: "12px" }} aria-label="Base URL" placeholder={m.base || "Compatible gateway URL (HTTPS)"} data-testid="setMediaBaseUrl" />
            <div className="field-hint">
              {m.base
                ? `Change this only for a proxy or a compatible gateway in front of ${m.name}.`
                : `${m.name} has no default official API base URL — enter your compatible gateway or proxy URL before saving.`}
            </div>
          </div>

          <div>
            <label className="field-label" htmlFor="mediaModelInput">Model</label>
            <input className="input" id="mediaModelInput" type="text" value={mediaDraft.model ?? savedCfg?.model ?? ""} onChange={(e) => setMediaDraft((d) => ({ ...d, model: e.target.value }))} placeholder={m.models.length > 1 ? `${m.models[0]} or ${m.models[1]}` : m.models[0]} list="mediaModelOptions" style={{ fontFamily: "var(--font-mono)", fontSize: "12px" }} data-testid="setMediaModel" />
            <datalist id="mediaModelOptions">{m.models.map((md) => <option value={md} key={md} />)}</datalist>
            <div className="field-hint">Suggested for this provider: {m.models.map((md, i) => <span style={{ fontFamily: "var(--font-mono)" }} key={md}>{i > 0 ? " · " : ""}{md}</span>)}</div>
          </div>

          {mediaError ? (
            <div className="prov-warn" role="alert" data-testid="setMediaError">{mediaError}</div>
          ) : null}

          <div className="media-docs-strip">
            <div>
              <strong style={{ fontSize: "12.5px", display: "block" }}>Documentation</strong>
              <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>View setup instructions for this provider.</span>
            </div>
            <button type="button" className="pill-btn pill-light pill-sm" data-testid="setMediaDocs" onClick={() => act({ type: "ui/toast", text: `Docs for ${m.name}` })}>View docs <UiIcon name="external" size={11} /></button>
          </div>

          <div className="media-foot">
            <span className="media-foot-note">Changes are not saved until you select Save.</span>
            <div className="od-cluster">
              <button type="button" className="pill-btn pill-light pill-sm" disabled={!s.mediaConfigured && !cfg && !savedCfg} data-testid="setMediaClear" onClick={() => {
                void (async () => {
                  setMediaError(null);
                  try {
                    await mediaProviderDelete({ provider_id: slotId });
                  } catch (err) {
                    const msg = sanitizeMediaSaveError(err, "", "");
                    setMediaError(msg);
                    act({ type: "ui/toast", text: msg });
                    return;
                  }
                  const nextConfigs = { ...mediaConfigs };
                  delete nextConfigs[slotId];
                  act({
                    type: "settings/setMediaProvider",
                    patch: {
                      selectedMediaProviderId: sel,
                      showMediaDefaults: false,
                      mediaConfigured: false,
                      mediaKeyMask: "",
                      mediaConfigs: nextConfigs,
                    },
                  });
                  setMediaDraft((d) => ({ ...d, apiKey: "" }));
                  setMediaPassphrase("");
                  act({ type: "ui/toast", text: "Cleared media configuration" });
                })();
              }}>Clear configuration</button>
              <button type="button" className="pill-btn pill-dark pill-sm" disabled={mediaSaving} data-testid="setMediaSave" onClick={() => {
                void handleSaveMedia();
              }}>{mediaSaving ? "Saving…" : (savedCfg?.configured || cfg ? "Save changes" : "Save")}</button>
            </div>
          </div>
        </div>

        <button type="button" className="cli-provider-card od-row" style={{ justifyContent: "space-between", textAlign: "left", width: "100%", marginTop: "14px" }} data-testid="setMediaComingSoon" onClick={() => act({ type: "settings/setMediaProvider", patch: { showComingSoonMedia: !s.showComingSoonMedia } })}>
          <strong style={{ fontSize: "13px" }}>{s.showComingSoonMedia ? "▾" : "▸"} Coming soon ({remainingComingSoon.length})</strong>
          <span className="badge-pill badge-neutral">{s.showComingSoonMedia ? "Hide" : "Show"}</span>
        </button>
        {s.showComingSoonMedia ? (
          <div className="card-subtle od-stack" style={{ "--od-gap": 0, marginTop: "10px" } as CSSProperties}>
            <p className="section-sub" style={{ fontSize: "12px", marginBottom: "4px" }}>Planned adapters — nothing to configure yet. {configuredCount ? `${configuredCount} provider${configuredCount === 1 ? "" : "s"} configured on this device.` : "No media provider configured on this device yet."}</p>
            {remainingComingSoon.map((cs) => (
              <div className="cs-row" key={cs.id}>
                <div>
                  <div className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}><strong style={{ fontSize: "12.5px" }}>{cs.name}</strong></div>
                  <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>{cs.sub}</div>
                </div>
                <button type="button" className="pill-btn pill-light pill-sm">View docs ↗</button>
              </div>
            ))}
          </div>
        ) : null}

        <button type="button" className="cli-provider-card od-row" style={{ justifyContent: "space-between", textAlign: "left", width: "100%", marginTop: "14px" }}>
          <strong style={{ fontSize: "13px" }}>{s.showMediaDefaults ? "▾" : "▸"} Studio defaults</strong>
          <span className="badge-pill badge-neutral">{s.showMediaDefaults ? "Hide" : "Show"}</span>
        </button>
        {s.showMediaDefaults ? (
          <div className="card-subtle od-stack" style={{ "--od-gap": "14px", marginTop: "10px" } as CSSProperties}>
            <div>
              <strong style={{ fontSize: "13px", display: "block" }}>Engine routing</strong>
              <p className="section-sub" style={{ fontSize: "12px", margin: "3px 0 0" }}>One provider per slot, in any combination you like. Nothing is pre-selected and Crevv ranks nothing — pick whichever provider you saved a key for, and this device remembers it.</p>
            </div>
          </div>
        ) : null}
      </>
    );
  };

  // ---- 右栏按 section 切换（原型 L7079-7171 逐字）----
  const rightHtml = () => {
    if (section === "models") {
      return (
        <>
          <div className="card-subtle od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "10px", marginBottom: "14px" }}>
            <div className="od-stack" style={{ "--od-gap": "3px", flex: "1 1 320px" } as CSSProperties}>
              <div className="od-cluster" style={{ "--od-gap": "7px" } as CSSProperties}>
                <span className="badge-pill badge-sky">BYOK</span>
                <strong style={{ fontSize: "13px" }}>Your own CLIs, your own API keys</strong>
              </div>
              <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>Crevv never hosts, mints or shares publishing credentials. Whatever you connect here is stored only on this device.</span>
            </div>
            <button type="button" className="pill-btn pill-outline pill-sm" onClick={() => { setSection("models"); setProviderTab("api-providers"); }}>Manage your keys ›</button>
          </div>
          <div className="seg-tabs" style={{ marginBottom: "16px" }}>
            <button type="button" className={`seg-tab${providerTab === "local-cli" ? " active" : ""}`} data-testid="setProviderTabLocal" onClick={() => setProviderTab("local-cli")}>{cliScannedAt ? `Local CLI (${savedCliRows.length})` : "Local CLI"}</button>
            <button type="button" className={`seg-tab${providerTab === "api-providers" ? " active" : ""}`} data-testid="setProviderTabApi" onClick={() => setProviderTab("api-providers")}>API providers ({apiEngineRows.length})</button>
          </div>
          {providerTab === "local-cli" ? localCliPane() : apiProvidersPane()}
        </>
      );
    }
    if (section === "general") {
      return (
        <>
          <h2 style={{ fontSize: "17.5px", fontWeight: 700, marginBottom: "14px" }}>General Preferences</h2>
          <div className="od-stack" style={{ "--od-gap": "14px" } as CSSProperties}>
            <div className="accounts-grid">
              <div><label className="field-label" htmlFor="setGeneralLang">Interface / Copy Language</label><DarkSelect className="select" id="setGeneralLang" value={normalizeLanguageCode(s.general?.language)} data-testid="setGeneralLang" onChange={(e) => act({ type: "settings/setGeneral", key: "language", value: e.target.value })}>{LANGUAGE_OPTIONS.map((opt) => <option value={opt.value} key={opt.value}>{opt.label}</option>)}</DarkSelect></div>
              <div><label className="field-label" htmlFor="setDefaultMode">Default Studio Mode</label><DarkSelect className="select" id="setDefaultMode" value={s.general?.defaultMode} data-testid="setDefaultMode" onChange={(e) => act({ type: "settings/setGeneral", key: "defaultMode", value: e.target.value })}>{STUDIO_TYPE_KEYS.map((k) => <option value={k} key={k}>{typeLabel(k)}</option>)}</DarkSelect></div>
              <div><label className="field-label" htmlFor="setTimezone">Timezone</label><DarkSelect className="select" id="setTimezone" value={s.general?.timezone} data-testid="setTimezone" onChange={(e) => act({ type: "settings/setGeneral", key: "timezone", value: e.target.value })}>{["Asia/Taipei (UTC+8)", "America/Los_Angeles (UTC-8)", "UTC"].map((v) => <option value={v} key={v}>{v}</option>)}</DarkSelect></div>
              <div><label className="field-label" htmlFor="setDateFormat">Date / Time Format</label><DarkSelect className="select" id="setDateFormat" value={s.general?.dateFormat} data-testid="setDateFormat" onChange={(e) => act({ type: "settings/setGeneral", key: "dateFormat", value: e.target.value })}>{["24-hour (YYYY-MM-DD)", "12-hour (MM/DD/YYYY)"].map((v) => <option value={v} key={v}>{v}</option>)}</DarkSelect></div>
              <div><label className="field-label" htmlFor="setDensitySelect">Layout Density</label><DarkSelect className="select" id="setDensitySelect" value={s.general?.density === "compact" ? "compact" : "standard"} data-testid="setDensitySelect" onChange={(e) => act({ type: "settings/setDensity", density: e.target.value })}><option value="standard">Standard (Spacious)</option><option value="compact">Compact</option></DarkSelect></div>
              <div><label className="field-label" htmlFor="setFontScaleSelect">Text Size</label><DarkSelect className="select" id="setFontScaleSelect" value={s.general?.fontScale === "large" ? "large" : "standard"} data-testid="setFontScaleSelect" onChange={(e) => act({ type: "settings/setGeneral", key: "fontScale", value: e.target.value })}><option value="standard">Standard (15px)</option><option value="large">Large (16px)</option></DarkSelect></div>
            </div>
            <div className="card-subtle od-stack" style={{ "--od-gap": "7px" } as CSSProperties} data-testid="settings-mkt-regions">
              <strong style={{ fontSize: "13.5px" }}>Marketing Calendar Regions</strong>
              <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>Default region is used when no manual regions are selected; manual selections win otherwise.</span>
              <div className="od-cluster" style={{ "--od-gap": "8px" } as CSSProperties}>
                {MARKETING_CALENDAR_REGIONS.map((code) => (
                  <label key={`default-${code}`} className="od-cluster" style={{ "--od-gap": "3px" } as CSSProperties}>
                    <input
                      type="radio"
                      name="settings-mkt-default"
                      value={code}
                      checked={mktDefault === code}
                      onChange={() => {
                        setMktSaved(false);
                        setMktDefault(code);
                      }}
                    />
                    <span style={{ fontSize: "12px" }}>{code} (default)</span>
                  </label>
                ))}
              </div>
              <div className="od-cluster" style={{ "--od-gap": "8px" } as CSSProperties}>
                {MARKETING_CALENDAR_REGIONS.map((code) => (
                  <label key={`manual-${code}`} className="od-cluster" style={{ "--od-gap": "3px" } as CSSProperties}>
                    <input
                      type="checkbox"
                      data-testid={`settings-mkt-region-${code}`}
                      checked={mktManual.includes(code)}
                      onChange={() => toggleManualRegion(code)}
                    />
                    <span style={{ fontSize: "12px" }}>{code}</span>
                  </label>
                ))}
              </div>
              <div className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}>
                <button
                  type="button"
                  className="pill-btn pill-dark pill-sm"
                  data-testid="settings-mkt-save"
                  onClick={saveMarketingRegions}
                >
                  Save Regions
                </button>
                {mktSaved ? (
                  <span data-testid="settings-mkt-saved" style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>Saved</span>
                ) : null}
              </div>
            </div>
            <div className="card-subtle od-stack" style={{ "--od-gap": "6px", background: "var(--sky-soft)", borderColor: "var(--sky-selected)" } as CSSProperties}>
              <div className="od-cluster" style={{ "--od-gap": "7px" } as CSSProperties}>
                <span className="badge-pill badge-active"><UiIcon name="lock" size={10} /> Manual approval</span>
                <strong style={{ fontSize: "13.5px" }}>Live publishing always asks you first</strong>
              </div>
              <span style={{ fontSize: "12px", color: "var(--ink-ui)" }}>There is no global “one-click publish” switch. Studio, Quick Post, Calendar, Campaigns, and workflow runs always stop for your confirmation before anything goes live.</span>
              <div className="od-cluster" style={{ "--od-gap": "6px" } as CSSProperties}>
                <button type="button" className="pill-btn pill-light pill-sm">Review workflow gates ›</button>
                <button type="button" className="pill-btn pill-light pill-sm">Review distribution plans ›</button>
              </div>
            </div>
            <label className="card-subtle od-row" style={{ justifyContent: "space-between", cursor: "pointer" }}>
              <span>
                <strong style={{ display: "block", fontSize: "13.5px" }}>Auto-save workspace drafts locally</strong>
                <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>Keep Canvas, Studio, and Library changes synced continuously</span>
              </span>
              <input type="checkbox" id="setAutoSave" checked={!!s.general?.autoSave} data-testid="setAutoSave" onChange={() => act({ type: "settings/toggleAutoSave" })} />
            </label>
          </div>
        </>
      );
    }
    if (section === "instructions") {
      return (
        <>
          <h2 style={{ fontSize: "17.5px", fontWeight: 700, marginBottom: "6px" }}>Instructions &amp; Rules</h2>
          <p className="section-sub" style={{ marginBottom: "12px" }}>Optional guidelines injected into Home Chat and Studio drafting. They are prompts for your own models, not Crevv policy.</p>
          <div className="od-stack" style={{ "--od-gap": "12px" } as CSSProperties}>
            <div className="od-cluster">
              <button type="button" className="pill-btn pill-light pill-sm" data-testid="setRuleAddHype" onClick={() => setRulesDraft((t) => `${t ?? s.instructions ?? ""}\n- Avoid hype claims`.trim())}>+ Avoid hype claims</button>
              <button type="button" className="pill-btn pill-light pill-sm" data-testid="setRuleAddContinuity" onClick={() => setRulesDraft((t) => `${t ?? s.instructions ?? ""}\n- Novel Continuity Guard`.trim())}>+ Novel Continuity Guard</button>
            </div>
            <textarea className="textarea" id="setInstructionsInput" rows={5} value={rulesDraft ?? s.instructions} data-testid="setInstructionsInput" onChange={(e) => setRulesDraft(e.target.value)} />
            <div className="od-row" style={{ justifyContent: "flex-end" }}>
              <button type="button" className="pill-btn pill-dark pill-sm" data-testid="setSaveRules" onClick={() => { const next = rulesDraft ?? s.instructions; if (!(next ?? "").trim()) return; act({ type: "settings/setInstructions", text: next }); act({ type: "ui/toast", text: "Rules saved" }); }}>Save Rules</button>
            </div>
          </div>
        </>
      );
    }
    if (section === "memory") {
      const mq = (s.memorySearch || "").trim().toLowerCase();
      const entries = (s.memoryEntries ?? []).filter((m) => !mq || `${m.scope} ${m.title} ${m.text}`.toLowerCase().includes(mq));
      return (
        <>
          <h2 style={{ fontSize: "17.5px", fontWeight: 700, marginBottom: "12px" }}>Memory</h2>
          <div className="od-stack" style={{ "--od-gap": "12px" } as CSSProperties}>
            <label className="card-subtle od-row" style={{ justifyContent: "space-between", cursor: "pointer" }}>
              <span>
                <strong style={{ display: "block", fontSize: "13.5px" }}>Enable Persistent Workspace Memory</strong>
                <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>Enforces locked character bibles, brand tone &amp; analytics learnings</span>
              </span>
              <input type="checkbox" id="setMemoryEnabled" checked={!!s.memoryEnabled} data-testid="setMemoryEnabled" onChange={() => act({ type: "settings/setMemory", key: "enabled", value: !s.memoryEnabled })} />
            </label>
            <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
              <input className="input" id="setMemorySearchInput" type="search" value={s.memorySearch ?? ""} data-testid="setMemorySearch" onChange={(e) => act({ type: "settings/setMemory", key: "search", value: e.target.value })} placeholder="Search memory entries..." style={{ maxWidth: "260px" }} />
              <button type="button" className="pill-btn pill-outline pill-sm" data-testid="setMemoryResetChat" onClick={() => act({ type: "ui/toast", text: "Home chat history reset" })}>Reset Home Chat History</button>
            </div>
            <div className="od-stack" style={{ "--od-gap": "10px" } as CSSProperties} id="settingsMemoryListBox">
              {entries.map((m) => (
                <div className="cli-provider-card od-stack" style={{ "--od-gap": "6px" } as CSSProperties} key={m.id}>
                  <div className="od-row" style={{ justifyContent: "space-between" }}>
                    <div className="od-cluster">
                      <span className="badge-pill badge-sky">{m.scope}</span>
                      <strong>{m.title}</strong>
                    </div>
                    <div className="od-cluster">
                      <button type="button" className="pill-btn pill-light pill-sm" data-testid={`setMemLock-${m.id}`} onClick={() => act({ type: "settings/toggleMemoryLock", memoryId: m.id })}>{m.locked ? "Locked" : "Unlocked"}</button>
                      <button type="button" className="pill-btn pill-danger pill-sm" data-testid={`setMemRemove-${m.id}`} onClick={() => act({ type: "settings/removeMemory", memoryId: m.id })}>Remove</button>
                    </div>
                  </div>
                  <input className="input" type="text" defaultValue={m.text} data-testid={`setMemText-${m.id}`} onChange={(e) => act({ type: "settings/updateMemoryText", memoryId: m.id, text: e.target.value })} style={{ fontSize: "12.5px", padding: "6px 10px" }} aria-label="Memory rule text" />
                </div>
              )) || <p className="section-sub">No memory entries match your search.</p>}
            </div>
            <div className="card-subtle od-stack" style={{ "--od-gap": "8px" } as CSSProperties}>
              <strong style={{ fontSize: "13px" }}>+ Add Memory Rule</strong>
              <div className="accounts-grid">
                <input className="input" id="newMemScopeInput" type="text" placeholder="Scope (e.g. Character Bible)" value={memDraft.scope} data-testid="setNewMemScope" onChange={(e) => setMemDraft((d) => ({ ...d, scope: e.target.value }))} />
                <input className="input" id="newMemTitleInput" type="text" placeholder="Rule title" value={memDraft.title} data-testid="setNewMemTitle" onChange={(e) => setMemDraft((d) => ({ ...d, title: e.target.value }))} />
              </div>
              <div className="od-row">
                <input className="input" id="newMemTextInput" type="text" placeholder="Describe locked visual, outfit, tone, or pacing detail..." value={memDraft.text} data-testid="setNewMemText" onChange={(e) => setMemDraft((d) => ({ ...d, text: e.target.value }))} />
                <button type="button" className="pill-btn pill-dark pill-sm" data-testid="setAddMemRule" onClick={() => {
                  if (!memDraft.title.trim()) return;
                  // CV-76 E14-2：重复同键（scope+title+text）不产生重复项。
                  if ((s.memoryEntries ?? []).some((m) => m.title === memDraft.title && m.scope === (memDraft.scope || "General") && m.text === memDraft.text)) return;
                  act({ type: "settings/addMemory", memory: { id: `mem-${Date.now()}`, scope: memDraft.scope || "General", title: memDraft.title, text: memDraft.text, locked: false } });
                  setMemDraft({ scope: "", title: "", text: "" });
                }}>Add Rule</button>
              </div>
            </div>
          </div>
        </>
      );
    }
    if (section === "media") {
      return mediaPane();
    }
    if (section === "mcp") {
      return (
        <>
          <h2 style={{ fontSize: "17.5px", fontWeight: 700, marginBottom: "12px" }}>Crevv MCP Servers</h2>
          <div className="od-stack" style={{ "--od-gap": "10px" } as CSSProperties}>
            {(s.mcpServers ?? []).map((m) => (
              <div className="cli-provider-card od-stack" style={{ "--od-gap": "8px" } as CSSProperties} key={m.id}>
                <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                  <div className="od-cluster">
                    <strong style={{ fontSize: "14px" }}>{m.name}</strong>
                    <span className={`badge-pill ${m.enabled ? "badge-active" : "badge-neutral"}`}>{m.enabled ? `Connected · ${m.latency || "20ms"}` : "Paused"}</span>
                  </div>
                  <div className="od-cluster">
                    {/* CV-50 E15：原型 L9577-9583——Ping 换延迟徽标（10-28ms 随机）、
                        Enable/Disable 切 enabled、Remove 按 id 删。 */}
                    <button type="button" className="pill-btn pill-outline pill-sm" data-testid="setMcpPing" onClick={() => act({ type: "settings/pingMcp", serverId: m.id, latency: `${10 + Math.floor(Math.random() * 18)}ms` })}>Ping</button>
                    <button type="button" className={`pill-btn ${m.enabled ? "pill-light" : "pill-dark"} pill-sm`} data-testid={`setMcpToggle-${m.id}`} onClick={() => act({ type: "settings/toggleMcp", serverId: m.id })}>{m.enabled ? "Disable" : "Enable"}</button>
                    <button type="button" className="pill-btn pill-danger pill-sm" aria-label="Remove MCP" data-testid={`setMcpRemove-${m.id}`} onClick={() => act({ type: "settings/removeMcp", serverId: m.id })}><UiIcon name="trash" size={12} /></button>
                  </div>
                </div>
                <div style={{ fontSize: "12.5px", color: "var(--ink-muted)" }}>{m.desc}</div>
                <div className="od-cluster">
                  <span style={{ fontFamily: "var(--font-mono)", fontSize: "11px", color: "var(--ink-subtle)" }}>{m.endpoint || "stdio://mcp"}</span>
                  {(m.tools || []).map((tl) => <span className="kbd-chip" key={tl}>{tl}</span>)}
                </div>
              </div>
            ))}
            <div className="card-subtle od-stack" style={{ "--od-gap": "8px" } as CSSProperties}>
              <strong style={{ fontSize: "13px" }}>+ Add Custom MCP Server</strong>
              <div className="accounts-grid">
                <input className="input" id="newMcpNameInput" data-testid="newMcpNameInput" type="text" placeholder="Server name" value={mcpDraft.name} onChange={(e) => setMcpDraft((d) => ({ ...d, name: e.target.value }))} />
                <input className="input" id="newMcpEndpointInput" data-testid="newMcpEndpointInput" type="text" placeholder={"stdio://... or http" + "s://..."} value={mcpDraft.endpoint} onChange={(e) => setMcpDraft((d) => ({ ...d, endpoint: e.target.value }))} />
              </div>
              <div className="od-row">
                <input className="input" id="newMcpDescInput" data-testid="newMcpDescInput" type="text" placeholder="Exposed tools or purpose..." value={mcpDraft.desc} onChange={(e) => setMcpDraft((d) => ({ ...d, desc: e.target.value }))} />
                {/* CV-50 E15：原型 L9583-9588——非空名才入列表，id 由调用方生成，
                    默认 endpoint/desc/tools/latency 与原型同。 */}
                <button type="button" className="pill-btn pill-dark pill-sm" data-testid="setAddMcpBtn" onClick={() => {
                  const name = mcpDraft.name.trim();
                  if (!name) return;
                  act({
                    type: "settings/addMcp",
                    server: {
                      id: `mcp-${Date.now()}`,
                      name,
                      endpoint: mcpDraft.endpoint.trim() || "stdio://custom",
                      desc: mcpDraft.desc.trim() || "Custom MCP",
                      tools: ["custom_tool"],
                      enabled: true,
                      latency: "18ms",
                    },
                  });
                  setMcpDraft({ name: "", endpoint: "", desc: "" });
                }}>Add MCP</button>
              </div>
            </div>
          </div>
        </>
      );
    }
    if (section === "privacy") {
      return (
        <>
          <h2 style={{ fontSize: "17.5px", fontWeight: 700, marginBottom: "14px" }}>Privacy &amp; Workspace Backup</h2>
          <div className="od-stack" style={{ "--od-gap": "12px" } as CSSProperties}>
            <label className="card-subtle od-row" style={{ justifyContent: "space-between", cursor: "pointer" }}>
              <span>
                <strong style={{ display: "block", fontSize: "13.5px" }}>Local-first workspace storage</strong>
                <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>Drafts, canvases and personas live in this browser on this device — no Crevv account, no server copy</span>
              </span>
              {/* CV-50 E16：复选框写回 settings.privacyLocalFirst（原型 privacyLocalFirst）。 */}
              <input type="checkbox" id="setPrivacyLocal" data-testid="setPrivacyLocal" checked={s.privacyLocalFirst} onChange={(e) => act({ type: "settings/togglePrivacy", key: "privacyLocalFirst", value: e.target.checked })} />
            </label>
            <label className="card-subtle od-row" style={{ justifyContent: "space-between", cursor: "pointer" }}>
              <span>
                <strong style={{ display: "block", fontSize: "13.5px" }}>Mask API keys &amp; PII before LLM prompts</strong>
                <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>Scrubs tokens, emails, and phone numbers in Home, Canvas &amp; Studio prompts</span>
              </span>
              {/* CV-50 E16：复选框写回 settings.privacyRedactPii。 */}
              <input type="checkbox" id="setPrivacyRedact" data-testid="setPrivacyRedact" checked={s.privacyRedactPii} onChange={(e) => act({ type: "settings/togglePrivacy", key: "privacyRedactPii", value: e.target.checked })} />
            </label>
            <div className="card-subtle od-stack" style={{ "--od-gap": "10px" } as CSSProperties}>
              <div className="od-cluster">
                <button
                  type="button"
                  className="pill-btn pill-dark pill-sm"
                  data-testid="backupExportBtn"
                  disabled={backupBusy}
                  onClick={openExportModal}
                >
                  Export Workspace JSON
                </button>
                <button
                  type="button"
                  className="pill-btn pill-light pill-sm"
                  data-testid="backupImportBtn"
                  disabled={backupBusy}
                  onClick={() => importFileInputRef.current?.click()}
                >
                  Import Backup JSON
                </button>
                <input
                  ref={importFileInputRef}
                  type="file"
                  id="importWorkspaceFileInput"
                  data-testid="importWorkspaceFileInput"
                  accept=".json,application/json"
                  hidden
                  onChange={(e) => void handleImportFileChange(e)}
                />
                <button
                  type="button"
                  className="pill-btn pill-danger pill-sm"
                  data-testid="backupResetBtn"
                  disabled={backupBusy}
                  onClick={openResetModal}
                >
                  Reset Workspace Data
                </button>
              </div>
              {backupStatus ? (
                <div
                  role={backupStatus.kind === "error" ? "alert" : "status"}
                  data-testid="backupStatusMessage"
                  style={{
                    fontSize: "12.5px",
                    color:
                      backupStatus.kind === "error"
                        ? "var(--danger, #c43)"
                        : backupStatus.kind === "warn"
                          ? "var(--warn, #9a6700)"
                          : "var(--ink-muted)",
                  }}
                >
                  {backupStatus.text}
                </div>
              ) : null}
            </div>
            {exportModalOpen ? (
              <Modal id="backupExportDialog" title="Export Workspace Backup" onClose={closeExportModal}>
                <div className="od-stack" style={{ "--od-gap": "12px" } as CSSProperties}>
                  <p style={{ margin: 0, fontSize: "13px", color: "var(--ink-muted)" }}>
                    Exports your workspace state, all drafts, and non-secret engine and tool configuration as a JSON file. API keys and social credentials are never included.
                  </p>
                  <label className="od-row" style={{ gap: "8px", alignItems: "flex-start", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      data-testid="exportIncludeHistoryCheckbox"
                      checked={exportIncludeHistory}
                      onChange={(e) => setExportIncludeHistory(e.target.checked)}
                    />
                    <span style={{ fontSize: "13px" }}>Also export publish history</span>
                  </label>
                  {exportIncludeHistory ? (
                    <p data-testid="exportHistoryImpact" style={{ margin: 0, fontSize: "12px", color: "var(--ink-muted)" }}>
                      {EXPORT_HISTORY_IMPACT}
                    </p>
                  ) : null}
                  <div className="od-row" style={{ justifyContent: "flex-end", gap: "8px" }}>
                    <button type="button" className="pill-btn pill-light pill-sm" onClick={closeExportModal}>Cancel</button>
                    <button type="button" className="pill-btn pill-dark pill-sm" data-testid="exportConfirmBtn" onClick={() => void handleConfirmExport()}>Export</button>
                  </div>
                </div>
              </Modal>
            ) : null}
            {importModal ? (
              <Modal id="backupImportDialog" title="Import Workspace Backup" onClose={closeImportModal}>
                <div className="od-stack" style={{ "--od-gap": "12px" } as CSSProperties}>
                  <p style={{ margin: 0, fontSize: "13px", color: "var(--ink-muted)" }}>
                    Importing will replace your current workspace content, drafts ({importModal.summary.drafts}), and engine/tool configuration. API keys and social connections will not change.
                  </p>
                  {importModal.summary.dataProfile &&
                  importModal.summary.currentProfile &&
                  importModal.summary.dataProfile !== importModal.summary.currentProfile ? (
                    <p data-testid="importProfileNotice" style={{ margin: 0, fontSize: "12px", color: "var(--warn, #9a6700)" }}>
                      This backup came from another data environment ({importModal.summary.dataProfile}) and will be imported into the current environment ({importModal.summary.currentProfile}).
                    </p>
                  ) : null}
                  {importModal.summary.enginesRequiringUnlock.length > 0 ? (
                    <p data-testid="importUnlockNotice" style={{ margin: 0, fontSize: "12px", color: "var(--warn, #9a6700)" }}>
                      These engines changed endpoint or private-network settings and will require unlocking keys again: {importModal.summary.enginesRequiringUnlock.join(", ")}.
                    </p>
                  ) : null}
                  {importModal.summary.warnings.length > 0 ? (
                    <p data-testid="importWarningsNotice" style={{ margin: 0, fontSize: "12px", color: "var(--warn, #9a6700)" }}>
                      {importModal.summary.warnings.join(" ")}
                    </p>
                  ) : null}
                  {importModal.summary.hasPublishHistory ? (
                    <>
                      <label className="od-row" style={{ gap: "8px", alignItems: "flex-start", cursor: "pointer" }}>
                        <input
                          type="checkbox"
                          data-testid="importIncludeHistoryCheckbox"
                          checked={importIncludeHistory}
                          onChange={(e) => setImportIncludeHistory(e.target.checked)}
                        />
                        <span style={{ fontSize: "13px" }}>
                          Also import publish history from backup ({importModal.summary.publishHistory} records)
                        </span>
                      </label>
                      {importIncludeHistory ? (
                        <p data-testid="importHistoryImpact" style={{ margin: 0, fontSize: "12px", color: "var(--ink-muted)" }}>
                          {IMPORT_HISTORY_IMPACT}
                        </p>
                      ) : null}
                    </>
                  ) : null}
                  <div className="od-row" style={{ justifyContent: "flex-end", gap: "8px" }}>
                    <button type="button" className="pill-btn pill-light pill-sm" onClick={closeImportModal}>Cancel</button>
                    <button type="button" className="pill-btn pill-dark pill-sm" data-testid="importConfirmBtn" onClick={() => void handleConfirmImport()}>Confirm Import</button>
                  </div>
                </div>
              </Modal>
            ) : null}
            {resetModalOpen ? (
              <Modal id="backupResetDialog" title="Reset Workspace Data" onClose={closeResetModal}>
                <div className="od-stack" style={{ "--od-gap": "12px" } as CSSProperties}>
                  <div style={{ fontSize: "13px", color: "var(--ink-muted)" }}>
                    <strong>Will be cleared:</strong> workspace content (including backup and recovery files), all drafts, and pre-import backup snapshots.
                  </div>
                  <div style={{ fontSize: "13px", color: "var(--ink-muted)" }}>
                    <strong>Will be kept:</strong> API key files and passphrases, social connections, saved engine and tool configuration (Models &amp; providers will still list saved engines), login state, and marketing calendar regions. Publish history is kept unless you opt in below.
                  </div>
                  <label className="od-row" style={{ gap: "8px", alignItems: "flex-start", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      data-testid="resetClearHistoryCheckbox"
                      checked={resetClearHistory}
                      onChange={(e) => setResetClearHistory(e.target.checked)}
                    />
                    <span style={{ fontSize: "13px" }}>Also clear publish history</span>
                  </label>
                  {resetClearHistory ? (
                    <p data-testid="resetHistoryImpact" style={{ margin: 0, fontSize: "12px", color: "var(--ink-muted)" }}>
                      {RESET_HISTORY_IMPACT}
                    </p>
                  ) : null}
                  <div className="od-row" style={{ justifyContent: "flex-end", gap: "8px" }}>
                    <button type="button" className="pill-btn pill-light pill-sm" onClick={closeResetModal}>Cancel</button>
                    <button type="button" className="pill-btn pill-danger pill-sm" data-testid="resetConfirmBtn" onClick={() => void handleConfirmReset()}>Confirm Reset</button>
                  </div>
                </div>
              </Modal>
            ) : null}
          </div>
        </>
      );
    }
    // about：从真实 store 读取统计，导入/重置后实时反映当前工作台数据。
    const currentData = store ?? createInitialWorkbenchData();
    const bytesApprox = JSON.stringify(currentData).length;
    const activeCli = activeCliRow;
    const activeCliName = activeCli
      ? engineDisplayName({ kind: "cli", cli_id: activeCli.cli_id, name: activeCli.name, engine_id: activeCli.engine_id ?? undefined })
      : "None configured";
    const lockedCount = s.memoryEnabled ? (s.memoryEntries ?? []).filter((m) => m.locked).length : 0;
    return (
      <>
        <h2 style={{ fontSize: "17.5px", fontWeight: 700, marginBottom: "6px" }}>About crevv</h2>
        <p className="section-sub" style={{ marginBottom: "14px" }}>A local-first workbench other people use: connect your own CLIs and your own API keys, create content, send it to the destinations you connected, then automate those steps into a workflow you customize. Keys stay on this device. Publishing always waits for your confirmation.</p>
        <div className="cards-2col">
          <div className="card-subtle od-stack" style={{ "--od-gap": "6px" } as CSSProperties}>
            <div><strong>Version:</strong> Crevv Creator Studio</div>
            <div><strong>Active CLI:</strong> {activeCliName}</div>
            <div><strong>Storage Footprint:</strong> {formatBytes(bytesApprox)}</div>
          </div>
          <div className="card-subtle od-stack" style={{ "--od-gap": "6px" } as CSSProperties}>
            <div><strong>Projects / Boards:</strong> {currentData.projects.length} projects · {currentData.canvas.boards.length} boards</div>
            <div><strong>Memory Rules:</strong> {(s.memoryEntries ?? []).length} ({lockedCount} locked)</div>
            <div><strong>Active Plugins / Calendar:</strong> {currentData.plugins.filter((p) => p.enabled).length}/{currentData.plugins.length} · {currentData.calendar.events.length} events</div>
          </div>
        </div>
        <div className="od-row" style={{ marginTop: "14px", justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
          <span className="section-sub" id="settingsDiagStatus">All 11 views, isolated per-project Studio bundles &amp; closed-loop hooks ready.</span>
          {/* CV-76 E18（D-5 A）：本地自检——校验 store 必要字段/集合无重复/序列化往返非 null，
              结果写入本地 marker 并可见；零真实外部 API。 */}
          <button type="button" className="pill-btn pill-dark pill-sm" data-testid="setRunSelfCheck" onClick={() => {
            let passed = 0;
            let failed = 0;
            const check = (ok: boolean) => { if (ok) passed += 1; else failed += 1; };
            check(!!store && Array.isArray(store.workflows));
            check(Array.isArray(store?.community));
            check(Array.isArray(store?.plugins));
            const ids = (store?.community ?? []).map((c) => c.id);
            check(new Set(ids).size === ids.length);
            let roundTripOk = false;
            try {
              if (fullStore) roundTripOk = hydrateWorkbench(JSON.parse(JSON.stringify(serializeWorkbench(fullStore)))) !== null;
            } catch { roundTripOk = false; }
            check(roundTripOk);
            check(!JSON.stringify(store?.settings ?? {}).includes("sk-test-secret"));
            act({ type: "settings/setLocalMeta", patch: { lastSelfCheck: { passed, failed, at: new Date().toISOString() } } });
            act({ type: "ui/toast", text: `Self-check: ${passed} passed, ${failed} failed (local)` });
          }}>Run Self-Check</button>
          {s.lastSelfCheck ? (
            <span data-testid="setSelfCheckResult" data-passed={s.lastSelfCheck.passed} data-failed={s.lastSelfCheck.failed}>
              {s.lastSelfCheck.passed} passed / {s.lastSelfCheck.failed} failed
            </span>
          ) : null}
        </div>
      </>
    );
  };

  const populated = (
    <div className="settings-shell" data-testid="settings-shell">
      <aside className="settings-nav-pane" aria-label="Settings sections" data-testid="settings-nav-pane">
        {/* CV-50 E18（允许项）：data-nav="home" 接 navigateTo（home.tsx L72 同款 go 语义）。 */}
        <button type="button" className="nav-item" data-nav="home" data-testid="setBackHome" style={{ marginBottom: "6px", color: "var(--ink-muted)" }} onClick={() => { act({ type: "nav/set", nav: "home" }); navigateTo("home"); }}>‹ Back to Home</button>
        {NAV_ITEMS.map((item) => (
          <button
            type="button"
            key={item.id}
            data-testid={`settings-nav-${item.id}`}
            className={`settings-nav-item${section === item.id ? " active" : ""}`}
            data-settings-sec={item.id}
            onClick={() => setSection(item.id)}
          >
            <UiIcon name={item.icon} size={15} />
            <span>{item.label}</span>
          </button>
        ))}
      </aside>
      <div className="settings-content-card" data-testid="settings-content-card">{rightHtml()}</div>
    </div>
  );

  return (
    <PageFrame id="settings" title="Settings" subtitle="Installed CLIs, your own API keys, Memory, Media defaults, MCP & Backup">
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="Nothing here yet"
        emptyBody="Add available CLIs, saved keys, MCP servers, media providers, or instructions here."
        emptyActions={
          <>
            <ActionButton id="settings-add-mcp">Add MCP</ActionButton>
            <ActionButton id="settings-connect-cli">Connect platform CLI</ActionButton>
            <ActionButton id="settings-save-key">Save key</ActionButton>
          </>
        }
        skeleton={<SkeletonSettings />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
