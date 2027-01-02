/**
 * localSave.ts — CV-52 本地保存写盘封装（唯一编排层）
 *
 * 负责：序列化前剥离 settings.apiKeys（ADR-2 / Victoria 08:41 拍板，含演示
 * 密钥无豁免）；给包络填真实 ISO savedAt；写前 UTF-8 字节体积检查（5MB）；
 * 归一化往返判据 normalizeForCompare；D7 调用方字段类型校验（合法类型以
 * types.ts 的 WorkbenchData 顶层声明为准）；读盘/损坏恢复编排（ADR-3：
 * 主档 → .bak → 初始值，保留损坏件、一次性提示、立即写回）；以及读写命令的
 * callBridge 包装（带参一律 { params }，CV-65 形状规则）。
 *
 * 不负责：持久化纯函数本身（persist.ts 冻结，本文件只调用）；初始值构造
 * （initial.ts 冻结，回落一律调用 createInitialWorkbenchData）；文件系统的
 * 原子写与 .bak 落盘（Rust store/workbench.rs）；React 订阅与防抖调度
 * （localSaveHooks.ts）；auth 片段（AuthGate 顶层兄弟键，与本卡无关）。
 *
 * 存在理由：规格要求写盘封装是独立可测的新代码，冻结纯函数一字不改；把
 * 剥离/校验/恢复/体积/提示集中在纯逻辑层，才能让 AC-17/20/22、INV-7/9/11
 * 用 mock 的 callBridge 逐条证伪，而不需要真机 IPC。
 *
 * 铁律：写盘失败绝不回滚或改写内存 store；恢复写盘不受 autoSave 开关控制。
 */

import { getLocalTodayParts } from "../../bridge-contract.draft";
import { callBridge } from "../../bridge";
import { createInitialWorkbenchData } from "./initial";
import { recomputeAffectedPlans, reconcileCalendarEvents } from "../../lib/slotReconcile";
import { maybeMigrateLegacySampleArchive, type MigrationMarkerStorage } from "./sampleMigration";
import { hydrateWorkbench, serializeWorkbench, type PersistedWorkbench } from "./persist";
import type { WorkbenchData, WorkbenchStore } from "./types";

// ── 常量 ────────────────────────────────────────────────────────────────────

/** 单次存档体积上限（规格 §8.2，UTF-8 字节口径）。 */
export const MAX_ARCHIVE_BYTES = 5 * 1024 * 1024;

/** Tauri 命令名（host commands.rs 新增；不改既有 21 条）。 */
export const WORKBENCH_READ_COMMAND = "bridge_workbench_read";
export const WORKBENCH_WRITE_COMMAND = "bridge_workbench_write";

/** JSON-RPC 方法名（core dispatch.rs 新增分支）。 */
export const WORKBENCH_METHOD_READ = "workbench.read";
export const WORKBENCH_METHOD_WRITE = "workbench.write";

export const CORRUPTION_NOTICE = "Corrupted archive detected. Restored from backup or initial workspace; the original file was kept for inspection.";
export const OVERSIZE_NOTICE = "Archive exceeds 5 MB; auto-save is paused. Trim canvas content and save manually.";
export const WRITE_FAILED_NOTICE = "Failed to save archive; in-memory changes were kept.";

/**
 * 密钥形态判据（规格 §2.5 O-1 / AC-17）：精确键名或 sk-/AIza 前缀。禁用裸子串。
 * 值前缀判据要求 sk- 后至少 8 位密钥字符：冻结 mock 的 canvas.skills[0].id
 * 恰为 "sk-1"（技能 id，非密钥），裸 ^sk- 会假红；真实密钥形态均远超 8 位。
 */
const KEY_SHAPE_NAMES = new Set(["secret", "mask", "token", "credential", "apikey"]);
const KEY_SHAPE_VALUE = /^(?:sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{8,})/;

// ── 类型 ────────────────────────────────────────────────────────────────────

export interface SaveResult {
  ok: boolean;
  bytes: number;
  reason?: "too-large" | "write-failed" | "suspended";
  savedAt?: string;
  /** 给 UI 的可见提示文案（由 hook dispatch ui/toast）；成功写入时为 null。 */
  message: string | null;
}

export interface DiskSlots {
  main: string | null;
  backup: string | null;
  error?: string | null;
}

export interface LoadResult {
  data: WorkbenchData;
  /** true = 走了 .bak/初始值回落或字段修复，需要立即写回（幂等）。 */
  recovered: boolean;
  source: "archive" | "backup" | "initial" | "error";
  migrated: boolean;
  repaired: string[];
  notice: string | null;
  readError?: string | null;
}

interface HydratedData {
  data: WorkbenchData;
  migrated: boolean;
  repaired: string[];
}

export type NoticeSink = (text: string) => void;
export type LocalSaveFlush = () => Promise<SaveResult | null>;

// ── 模块级可注入状态（测试用 reset 清零；不碰真实账号/HOME） ─────────────────

let noticeSink: NoticeSink | null = null;
let closeFlush: LocalSaveFlush | null = null;
let cancelPendingSave: (() => void) | null = null;
let autoSavePaused = false;
let persistenceSuspended = false;
let skipNextHydrationWrite = false;

/** UI 提示出口由 hook 注入（dispatch ui/toast），核心逻辑只发文案。 */
export function setNoticeSink(fn: NoticeSink | null): void {
  noticeSink = fn;
}

/** 注册关闭 flush（由 useLocalSave 在挂载时注册，卸载时注销）。 */
export function registerCloseFlush(fn: LocalSaveFlush | null): void {
  closeFlush = fn;
}

/** Register debounce timer cancel callback (used during import/reset reload). */
export function registerCancelDebounce(fn: (() => void) | null): void {
  cancelPendingSave = fn;
}

/** Suspend autosave, toggle-off save, and close flush during import/reset reload. */
export function setPersistenceSuspended(suspended: boolean): void {
  persistenceSuspended = suspended;
  if (suspended) cancelPendingSave?.();
}

export function isPersistenceSuspended(): boolean {
  return persistenceSuspended;
}

/** Mark the next `persist/hydrate` dispatch as disk-reload so it will not write back. */
export function requestSkipNextHydrationWrite(): void {
  skipNextHydrationWrite = true;
}

export function consumeSkipNextHydrationWrite(): boolean {
  if (!skipNextHydrationWrite) return false;
  skipNextHydrationWrite = false;
  return true;
}

/** 窗口关闭调用：无注册则 no-op；任何异常被吞掉，绝不阻塞退出。 */
export async function flushOnClose(): Promise<SaveResult | null> {
  if (persistenceSuspended || !closeFlush) return null;
  try {
    return await closeFlush();
  } catch {
    return null;
  }
}

/** Save Draft（手动立即通道）：复用同一最新快照 flush，不受 autoSave 开关控制。 */
export function saveDraftNow(): Promise<SaveResult | null> {
  return flushOnClose();
}

/** 超限时自动保存通道暂停状态（体积回落后由 saveWorkbench 自动恢复）。 */
export function isAutoSavePaused(): boolean {
  return autoSavePaused;
}

/** 仅供测试复位模块级状态，避免用例间串扰。 */
export function resetLocalSaveForTests(): void {
  noticeSink = null;
  closeFlush = null;
  cancelPendingSave = null;
  autoSavePaused = false;
  persistenceSuspended = false;
  skipNextHydrationWrite = false;
}

function emitNotice(text: string): void {
  if (noticeSink) noticeSink(text);
}

// ── 纯函数：剥离 / 归一化 / 包络 / 体积 / 密钥形态 / 类型校验 ────────────────

const DRAFT_SECRET_KEYS = new Set(["secret", "apikey", "passphrase", "token", "credential"]);

function stripDraftSecrets(drafts: unknown): Record<string, Record<string, unknown>> | undefined {
  if (!drafts || typeof drafts !== "object" || Array.isArray(drafts)) return undefined;
  const cleaned: Record<string, Record<string, unknown>> = {};
  for (const [pid, entry] of Object.entries(drafts as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const safe: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(entry as Record<string, unknown>)) {
      if (!DRAFT_SECRET_KEYS.has(k.toLowerCase())) safe[k] = v;
    }
    cleaned[pid] = safe;
  }
  return cleaned;
}

/**
 * 归一化往返判据：删 settings.apiKeys 与 providerDrafts 中的敏感字段，其余保持原样。
 */
export function normalizeForCompare(data: WorkbenchData): WorkbenchData {
  if (data === null || typeof data !== "object") return data;
  const settings = data.settings as
    | (WorkbenchData["settings"] & { apiKeys?: unknown; providerDrafts?: unknown })
    | undefined;
  if (settings === null || typeof settings !== "object") {
    return { ...data };
  }
  const { apiKeys: _dropped, providerDrafts, ...rest } = settings;
  const nextSettings: Record<string, unknown> = { ...rest };
  if (providerDrafts !== undefined) {
    const safeDrafts = stripDraftSecrets(providerDrafts);
    if (safeDrafts !== undefined) nextSettings.providerDrafts = safeDrafts;
  }
  return { ...data, settings: nextSettings as unknown as WorkbenchData["settings"] };
}

/**
 * 写盘剥离（ADR-2）：复制 store，只把 data.settings.apiKeys 整字段删掉。
 * 不改真实 store、不改冻结纯函数；serializeWorkbench 只取 data，故 ui/
 * past/future 天然不入存档（M4 变异由 AC-1/2 抓）。
 */
export function stripApiKeys(store: WorkbenchStore): WorkbenchStore {
  return { ...store, data: normalizeForCompare(store.data) };
}

/**
 * 构造持久化包络：调冻结的 serializeWorkbench 后，用真实 ISO 覆盖 savedAt
 * （serializeWorkbench 保持 savedAt:"" 不改；savedAt 只在包络层出现）。
 * savedAtIso 仅供确定性单测注入，生产始终取 new Date().toISOString()。
 */
export function buildEnvelope(store: WorkbenchStore, savedAtIso?: string): PersistedWorkbench {
  const envelope = serializeWorkbench(stripApiKeys(store));
  return { ...envelope, savedAt: savedAtIso ?? new Date().toISOString() };
}

/** 包络 → JSON 文本（真正的写盘 payload）。 */
export function stringifyEnvelope(envelope: PersistedWorkbench): string {
  return JSON.stringify(envelope);
}

/** UTF-8 字节数（中文按 3 字节，规格 §8.2 口径）。 */
export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** 写前体积检查：超限不写、不截断、保留现有存档。 */
export function checkArchiveSize(text: string): { ok: boolean; bytes: number; limit: number } {
  const bytes = utf8ByteLength(text);
  return { ok: bytes <= MAX_ARCHIVE_BYTES, bytes, limit: MAX_ARCHIVE_BYTES };
}

/**
 * 密钥形态深扫描（AC-17 / INV-52-7）。只返回命中的路径，绝不返回值本身。
 * 命中 = 键名归一后恰为 secret/mask/token/credential/apiKey，或字符串值以
 * sk-/AIza 开头。普通文本「secret link」「developer credentials」不命中
 * （它们是值且无 sk-/AIza 前缀），故禁用裸子串扫描。
 */
export function scanKeyShapes(value: unknown): string[] {
  const hits = new Set<string>();
  const seen = new WeakSet<object>();
  const walk = (node: unknown, path: string): void => {
    if (typeof node === "string") {
      if (KEY_SHAPE_VALUE.test(node)) hits.add(path);
      return;
    }
    if (node === null || typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${path}[${index}]`));
      return;
    }
    for (const [key, child] of Object.entries(node)) {
      const childPath = `${path}.${key}`;
      if (KEY_SHAPE_NAMES.has(key.toLowerCase())) hits.add(childPath);
      walk(child, childPath);
    }
  };
  walk(value, "$");
  return [...hits];
}

/** 单个 top-level 字段的合法类型类别（以 types.ts:73-128 声明为准）。 */
type FieldCheck = readonly [keyof WorkbenchData, (value: unknown) => boolean];
const isString = (v: unknown): boolean => typeof v === "string";
const isBoolean = (v: unknown): boolean => typeof v === "boolean";
const isNumber = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v);
const isArray = (v: unknown): boolean => Array.isArray(v);
const isObject = (v: unknown): boolean => v !== null && typeof v === "object" && !Array.isArray(v);
const isStringOrNull = (v: unknown): boolean => v === null || typeof v === "string";

const FIELD_CHECKS: readonly FieldCheck[] = [
  ["activeNav", isString],
  ["sidebarCollapsed", isBoolean],
  ["recentExpanded", isBoolean],
  ["workspaces", isArray],
  ["projects", isArray],
  ["personas", isArray],
  ["activeWorkspaceId", isString],
  ["activeProjectId", isString],
  ["activePersonaId", isString],
  ["chatThreads", isArray],
  ["activeThreadId", isString],
  ["homeComposerDraft", isString],
  ["homeComposerIntent", isString],
  ["homeEngineId", isString],
  ["homeLinkedTools", isArray],
  ["chatAttachedIds", isArray],
  ["homeLocalFiles", isArray],
  ["studio", isObject],
  ["studioByProject", isObject],
  ["canvas", isObject],
  ["library", isArray],
  ["libraryProjectFilter", isString],
  ["libraryViewMode", isString],
  ["libraryFilter", isString],
  ["libraryScheduleFilter", isString],
  ["libraryPinnedOnly", isBoolean],
  ["librarySearch", isString],
  ["librarySelectedIds", isArray],
  ["libraryPlayingId", isStringOrNull],
  ["calendar", isObject],
  ["plans", isArray],
  ["activePlanId", isString],
  ["workflows", isArray],
  ["activeWorkflowId", isString],
  ["workflowRunStep", isNumber],
  ["closedLoop", isObject],
  ["community", isArray],
  ["communityFilter", isString],
  ["communitySearch", isString],
  ["communitySavedOnly", isBoolean],
  ["communitySort", isString],
  ["plugins", isArray],
  ["settings", isObject],
  ["notifications", isArray],
];

/**
 * D7 调用方类型校验（规格 §5.4）：逐字段检查 WorkbenchData 顶层声明类型，
 * 嵌套至少到类别（canvas/settings 必须是 object）；非法字段用
 * createInitialWorkbenchData() 的同名字段覆盖，并返回修复清单。
 * hydrateWorkbench 只做存在性校验，这里补上类型层；apiKeys 缺失不属非法。
 */
export function validateWorkbenchData(raw: unknown): { data: WorkbenchData; repaired: string[] } | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const initial = createInitialWorkbenchData() as unknown as Record<string, unknown>;
  const source = raw as Record<string, unknown>;
  const repaired: string[] = [];
  const result: Record<string, unknown> = { ...source };
  for (const [key, check] of FIELD_CHECKS) {
    if (!check(source[key])) {
      result[key] = initial[key];
      repaired.push(key);
    }
  }
  return { data: result as unknown as WorkbenchData, repaired };
}

/**
 * 内存侧 apiKeys 回填契约（规格 §2.5 O-2）：存档不含 apiKeys 属正常；内存值
 * 由 createInitialWorkbenchData() 在 store 初始化时注入，读盘合并 settings 时
 * 以该内存值补齐，绝不写回存档。
 */
export function withMemoryApiKeys(data: WorkbenchData): WorkbenchData {
  const settings = data.settings as (WorkbenchData["settings"] & { apiKeys?: unknown }) | undefined;
  if (settings && "apiKeys" in settings) return data;
  const initial = createInitialWorkbenchData().settings as WorkbenchData["settings"] & {
    apiKeys?: unknown;
  };
  return {
    ...data,
    settings: { ...settings, apiKeys: initial.apiKeys } as WorkbenchData["settings"],
  };
}

/** JSON 文本 → 包络；任何解析失败返回 null，绝不抛到界面。 */
export function parseEnvelope(text: string | null): PersistedWorkbench | null {
  if (text === null || typeof text !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as PersistedWorkbench;
  } catch {
    return null;
  }
}

/** 单槽文本 → 水合 + D7 校验 + 内存 apiKeys 回填；失败返回 null。 */
export function hydrateFromEnvelope(text: string | null): HydratedData | null {
  const envelope = parseEnvelope(text);
  if (!envelope) return null;
  const hydrated = hydrateWorkbench(envelope);
  if (!hydrated) return null;
  const validated = validateWorkbenchData(hydrated.data);
  if (!validated) return null;
  let data = withMemoryApiKeys(validated.data);
  const repaired = [...validated.repaired];
  const reconciled = reconcileCalendarEvents(
    data.calendar.events ?? [],
    data.plans ?? [],
    data.projects ?? [],
  );
  if (reconciled.removedIds.length > 0) {
    const affectedPlanIds = new Set(
      reconciled.removedEvents.map((ev) => ev.planId).filter((id): id is string => Boolean(id)),
    );
    data = {
      ...data,
      calendar: {
        ...data.calendar,
        events: reconciled.events,
      },
      plans: recomputeAffectedPlans(data.plans ?? [], reconciled.events, affectedPlanIds),
    };
    repaired.push("calendar.events");
  }
  return {
    data,
    migrated: hydrated.migrated,
    repaired,
  };
}

// ── 命令包装（CV-65：带参必须 { params: {...} }，顶层键恰为 params） ──────────

/** 读档：无业务参数，但按 CV-65 无参也传 { params: {} }。 */
export function workbenchRead(): Promise<unknown> {
  return callBridge(WORKBENCH_READ_COMMAND, { params: {} });
}

/** 写档：payload 为 JSON 文本；repair=true 时 Rust 侧不把损坏主档备份进 .bak。 */
export function workbenchWrite(payload: string, repair = false): Promise<unknown> {
  return callBridge(WORKBENCH_WRITE_COMMAND, { params: { payload, repair } });
}

// ── 编排：写盘 / 读盘恢复 ───────────────────────────────────────────────────

export interface SaveOptions {
  /** 恢复写盘：跳过把损坏主档备份进 .bak，并把干净快照同时写入 .bak。 */
  repair?: boolean;
  /** 确定性单测注入 savedAt；生产不传。 */
  savedAtIso?: string;
}

/** data → 只含 data 的最小 store（用于恢复写回；ui/past/future 天然不入档）。 */
function storeOf(data: WorkbenchData): WorkbenchStore {
  return {
    data,
    ui: {
      openDialog: null,
      dialogPayload: null,
      accountFlyoutOpen: false,
      homePopover: null,
      canvasSkillOpen: false,
      selectedWireId: "",
      toast: null,
      pendingConfirms: {},
      pluginsFilter: "all",
      pluginsSearch: "",
      workflowMoreOpen: false,
    },
    past: [],
    future: [],
    dirty: false,
    hydrated: true,
  };
}

/**
 * 一次写盘：构造包络 → 体积检查 → callBridge 写命令。
 * 失败只返回失败结果 + 提示，绝不修改/回滚传入的 store（INV-52-9）。
 */
export async function saveWorkbench(
  store: WorkbenchStore,
  options: SaveOptions = {},
): Promise<SaveResult> {
  if (persistenceSuspended) {
    return { ok: false, reason: "suspended", bytes: 0, message: null };
  }
  const envelope = buildEnvelope(store, options.savedAtIso);
  const payload = stringifyEnvelope(envelope);
  const size = checkArchiveSize(payload);
  if (!size.ok) {
    autoSavePaused = true;
    emitNotice(OVERSIZE_NOTICE);
    return { ok: false, reason: "too-large", bytes: size.bytes, message: OVERSIZE_NOTICE };
  }
  autoSavePaused = false;
  try {
    await workbenchWrite(payload, options.repair ?? false);
    return { ok: true, bytes: size.bytes, savedAt: envelope.savedAt, message: null };
  } catch {
    emitNotice(WRITE_FAILED_NOTICE);
    return { ok: false, reason: "write-failed", bytes: size.bytes, message: WRITE_FAILED_NOTICE };
  }
}

/**
 * Safety-critical immediate write bypassing the 250ms debounce and autoSave flag.
 * Enforces the 5 MB archive cap and fails closed on any persistence error.
 */
export async function persistWorkbenchNow(
  data: WorkbenchData,
  options: SaveOptions = {},
): Promise<{ ok: true } | { ok: false; error: string }> {
  cancelPendingSave?.();
  const res = await saveWorkbench(storeOf(data), options);
  if (res.ok) return { ok: true };
  const fallback =
    res.reason === "too-large"
      ? OVERSIZE_NOTICE
      : res.reason === "suspended"
        ? "Persistence is temporarily suspended during backup restore."
        : WRITE_FAILED_NOTICE;
  return { ok: false, error: res.message ?? fallback };
}

/** 从 core 读回主档与 .bak 两个槽；传输/核心错误带 error 返回，不得冒充为空盘。 */
export async function readDiskSlots(): Promise<DiskSlots> {
  try {
    const raw = await workbenchRead();
    if (raw === null || typeof raw !== "object") return { main: null, backup: null };
    const slots = raw as { main?: unknown; backup?: unknown };
    return {
      main: typeof slots.main === "string" ? slots.main : null,
      backup: typeof slots.backup === "string" ? slots.backup : null,
    };
  } catch (err) {
    return {
      main: null,
      backup: null,
      error: err instanceof Error && err.message.trim() ? err.message : "Unable to read local workbench archive",
    };
  }
}

/**
 * 启动时读盘恢复：主档 → .bak → createInitialWorkbenchData()；任一回落路径
 * 保留损坏件（Rust 侧不删）、一次性提示、立即写回干净值（幂等，修复写盘
 * 不受 autoSave 开关控制）。任何环节都不抛异常。
 */
/** Refresh persisted calendar todayIso (and stale displayed month/focus when day rolled over). */
function syncCalendarToToday(data: WorkbenchData): WorkbenchData {
  const local = getLocalTodayParts();
  const cal = data.calendar;
  if (!cal || typeof cal !== "object") return data;
  if (cal.todayIso === local.todayIso) return data;
  return {
    ...data,
    calendar: {
      ...cal,
      todayIso: local.todayIso,
      year: local.year,
      month: local.month,
      focusedDate: local.todayIso,
    },
  };
}

export async function loadWorkbench(options?: {
  migrationStorage?: MigrationMarkerStorage | null;
}): Promise<LoadResult> {
  const slots = await readDiskSlots();

  if (slots.error) {
    // Transport/core failure: do NOT treat as empty disk and do NOT overwrite disk with mock data.
    return {
      data: createInitialWorkbenchData(),
      recovered: false,
      source: "error",
      migrated: false,
      repaired: [],
      notice: null,
      readError: slots.error,
    };
  }

  const fromMain = hydrateFromEnvelope(slots.main);
  if (fromMain) {
    const sampleCheck = maybeMigrateLegacySampleArchive(fromMain.data, {
      storage: options?.migrationStorage,
    });
    const syncedMain = syncCalendarToToday(sampleCheck.data);
    if (sampleCheck.migrated) {
      // Preserve the previous main archive in .bak (repair: false).
      await saveWorkbench(storeOf(syncedMain), { repair: false });
      return {
        data: syncedMain,
        recovered: false,
        source: "archive",
        migrated: true,
        repaired: fromMain.repaired,
        notice: null,
      };
    }
    const result: LoadResult = {
      data: syncedMain,
      recovered: fromMain.repaired.length > 0 || fromMain.migrated,
      source: "archive",
      migrated: fromMain.migrated,
      repaired: fromMain.repaired,
      notice: null,
    };
    if (result.recovered) {
      emitNotice(CORRUPTION_NOTICE);
      await saveWorkbench(storeOf(syncedMain), { repair: true });
      result.notice = CORRUPTION_NOTICE;
    }
    return result;
  }

  const fromBackup = hydrateFromEnvelope(slots.backup);
  if (fromBackup) {
    const sampleCheck = maybeMigrateLegacySampleArchive(fromBackup.data, {
      storage: options?.migrationStorage,
    });
    const syncedBackup = syncCalendarToToday(sampleCheck.data);
    emitNotice(CORRUPTION_NOTICE);
    await saveWorkbench(storeOf(syncedBackup), { repair: true });
    return {
      data: syncedBackup,
      recovered: true,
      source: "backup",
      migrated: fromBackup.migrated || sampleCheck.migrated,
      repaired: fromBackup.repaired,
      notice: CORRUPTION_NOTICE,
    };
  }

  // Confirmed first-use (both slots empty, read succeeded): use initial data without corruption notice.
  if (slots.main === null && slots.backup === null) {
    return {
      data: createInitialWorkbenchData(),
      recovered: false,
      source: "initial",
      migrated: false,
      repaired: [],
      notice: null,
    };
  }

  const initial = createInitialWorkbenchData();
  emitNotice(CORRUPTION_NOTICE);
  await saveWorkbench(storeOf(initial), { repair: true });
  return {
    data: initial,
    recovered: true,
    source: "initial",
    migrated: false,
    repaired: [],
    notice: CORRUPTION_NOTICE,
  };
}
