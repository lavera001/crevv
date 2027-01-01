// draftSession.ts — CV-54 共享草稿生成会话（Lane A，T0/T6）
//
// 职责：把 UI 的三个生成入口（Home / Studio / Canvas）与 core 的 draft RPC
// 串起来：乐观排队 → 等首进度 → 拉帧累积 → 终态一次提交；取消幂等且保留
// 已生成前缀；失败保留草稿并用新 attempt_id 一键重试。
//
// 硬约束（规格 §2.2 / §7 AC-13/15/16）：
// - 高频流式帧只累积在本模块私有 ref（快照只读拷贝），**绝不 dispatch reducer**；
//   终态由调用方一次性提交。
// - 一切 front→core 调用只经 bridge.ts 的 11 个包装（AC-CV54-5），本文件不 invoke。
// - -32001 与上游错误只透出 method-aware 友好文案，绝不回显 raw key/报文。
// - 不碰真实账号/真实 key/真实网络；transport 可注入，默认全 mock 友好。

import {
  BridgeCallError,
  draftCancel,
  draftGenerate,
  draftProgress,
  draftStatus,
  errorHint,
  type CrevvMethod,
} from "../bridge";
import type { DraftArtifactWire, DraftForm, UpstreamRefWire } from "./draftMedia";

export type DraftFrameKind = "token" | "thinking" | "progress";

/** 与 core crates/core/src/draft/mod.rs DraftFrame 对齐（wire 形状）。 */
export type DraftFrame = {
  kind: DraftFrameKind;
  text?: string;
  finish?: string;
};

export type DraftAck = {
  request_id: number;
  draft_id: string;
  attempt_id: number;
  form?: DraftForm;
  /** CV-134 provenance: layered memory files core read into the prompt. */
  memory_sources?: string[];
};

export type DraftStatusWire = {
  request_id: number;
  attempt_id: number;
  draft_id: string;
  status: string;
  text: string;
  kept_chars: number;
  queued_frames: number;
  done: boolean;
  error?: string;
  form?: DraftForm;
  artifacts?: DraftArtifactWire[];
};

export type DraftProgressWire = {
  frames: DraftFrame[];
  excess?: number;
  terminal?: string;
};

export type DraftCancelWire = {
  cancelled: boolean;
  kept_chars: number;
  status: string;
};

/** 唯一允许的 front→core 通道；测试可注入 mock，生产默认 bridge 包装。 */
export type DraftTransport = {
  generate: (params: {
    engine: string;
    engine_id: string;
    one_liner: string;
    persona?: string;
    persona_id?: string;
    project_id?: string;
    memory_enabled?: boolean;
    request_id: number;
    form?: DraftForm;
    source_node_id?: string;
    media_params?: Record<string, unknown>;
    upstream_refs?: UpstreamRefWire[];
    platform?: string;
    char_limit?: number;
  }) => Promise<unknown>;
  progress: (params: { request_id: number }) => Promise<unknown>;
  status: (params: { request_id: number; attempt_id?: number }) => Promise<unknown>;
  cancel: (params: { request_id: number }) => Promise<unknown>;
};

export const defaultDraftTransport: DraftTransport = {
  generate: draftGenerate,
  progress: draftProgress,
  status: draftStatus,
  cancel: draftCancel,
};

export type DraftPhase =
  | "idle"
  | "queued"
  | "waiting"
  | "streaming"
  | "succeeded"
  | "cancelled"
  | "failed";

/** 只读快照：UI 拿它渲染，不拿它写回流式帧。 */
export type DraftSnapshot = {
  requestId: number;
  attemptId: number | null;
  draftId: string | null;
  phase: DraftPhase;
  text: string;
  keptChars: number;
  frameCount: number;
  firstProgressMs: number | null;
  stalled: boolean;
  terminal?: string;
  error?: string;
  form?: DraftForm;
  artifacts?: DraftArtifactWire[];
  progressHint?: string;
  memorySources?: string[];
};

export type SecretLockedInfo = {
  engineId: string;
  isMedia: boolean;
  form?: DraftForm;
};

export type DraftSessionOptions = {
  /** "cli" 或 "api"；与 core DraftRequest.engine 一致。 */
  engine: "cli" | "api";
  engineId: string;
  oneLiner: string;
  persona?: string;
  /** CV-134: identity only; core reads layered memory files. */
  personaId?: string;
  projectId?: string;
  /** CV-134: Settings memory toggle; false = core reads no memory files. */
  memoryEnabled?: boolean;
  form?: DraftForm;
  sourceNodeId?: string;
  mediaParams?: Record<string, unknown>;
  upstreamRefs?: UpstreamRefWire[];
  /** CV-133: target platform label; core appends the output contract. */
  platform?: string;
  /** CV-133: explicit character limit for the target platform. */
  charLimit?: number;
  transport?: DraftTransport;
  /** 默认 120ms；仅影响轮询频率，不是首字预算。 */
  pollIntervalMs?: number;
  /** 首进度预算，默认 1000ms（规格 §3）。 */
  firstProgressMs?: number;
  /** 无进度事故告警，默认 3000ms（规格 §3）。 */
  stallMs?: number;
  now?: () => number;
  /** 生成请求号来源；重试必须换号，避免 core "已在生成中"。 */
  nextRequestId?: () => number;
  onPhase?: (phase: DraftPhase, snapshot: DraftSnapshot) => void;
  onFrame?: (frame: DraftFrame, snapshot: DraftSnapshot) => void;
  onFirstProgress?: (snapshot: DraftSnapshot) => void;
  onStall?: (snapshot: DraftSnapshot) => void;
  onTerminal?: (snapshot: DraftSnapshot) => void;
  onError?: (hint: string, snapshot: DraftSnapshot) => void;
  onSecretLocked?: (engineId: string, info?: SecretLockedInfo) => void;
  timeoutMs?: number;
};

export type DraftSessionController = {
  start: () => Promise<void>;
  cancel: () => Promise<DraftCancelWire>;
  retry: () => Promise<void>;
  snapshot: () => DraftSnapshot;
  dispose: () => void;
};

const GENERIC_HINT = "Generation failed. Retry or check engine settings.";

/** 只放行 bridge 已知友好文案，杜绝任何 raw peer 文本/key 回显。 */
const KNOWN_HINTS: ReadonlySet<string> = new Set(
  [-32602, -32002, -32003, -32000, -32004, -32005, -32001].flatMap((code) =>
    ([
      undefined,
      "draft.generate",
      "draft.cancel",
      "draft.status",
      "draft.progress",
      "draft.read",
      "draft.save",
      "draft.delete",
      "engine.secret.set",
      // CV-70 独占：视频生成方法字面量禁止出现在 bridge.ts 以外的任何前端
      // 文件（cv70-video-boundary.test.ts AC-V-1 静态门禁）。草稿会话不会产生
      // 视频生成错误，这里不列；未知文案回退 GENERIC_HINT 仍安全。
      "adapter.probe",
    ] as Array<CrevvMethod | undefined>).map((method) => errorHint(code, undefined, method)),
  ),
);

function sanitizeHint(value: unknown): string {
  if (typeof value !== "string") return GENERIC_HINT;
  const trimmed = value.trim();
  if (!trimmed) return GENERIC_HINT;
  if (KNOWN_HINTS.has(trimmed)) return trimmed;
  // Fold obvious credential shapes into the generic hint.
  if (/sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{8,}|Bearer\s+\S+|authorization|api[_-]?key/i.test(trimmed)) {
    return GENERIC_HINT;
  }
  // Strip inline URLs instead of discarding the entire English error message.
  const withoutUrls = trimmed
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!withoutUrls) return GENERIC_HINT;
  // Allow concise safe English error hints including `=` and quotes.
  const capped = withoutUrls.length > 360 ? `${withoutUrls.slice(0, 359)}…` : withoutUrls;
  const looksLikeSafeText = /^[A-Za-z0-9_/*\-()[\]:,.'"`=!?;\s…]{2,360}$/.test(capped);
  return looksLikeSafeText ? capped : GENERIC_HINT;
}

export function parseSecretLockedError(err: unknown): SecretLockedInfo | null {
  if (err instanceof BridgeCallError) {
    const data = err.data as { kind?: unknown; scope?: unknown; engine_id?: unknown; form?: unknown } | undefined;
    const locked =
      data?.kind === "secret_locked" ||
      err.rawMessage?.includes("secret_locked") ||
      err.rawMessage?.toLowerCase().includes("key is locked");
    if (locked) {
      const form = typeof data?.form === "string" ? (data.form as DraftForm) : undefined;
      return {
        engineId: typeof data?.engine_id === "string" ? data.engine_id : "",
        isMedia:
          data?.scope === "media" ||
          Boolean(form && form !== "text") ||
          Boolean(err.rawMessage?.toLowerCase().includes("media provider")),
        ...(form ? { form } : {}),
      };
    }
  }
  return null;
}

export function isSecretLockedError(err: unknown): string | null {
  const parsed = parseSecretLockedError(err);
  return parsed ? parsed.engineId : null;
}

function safeHintFrom(err: unknown): string {
  if (err instanceof BridgeCallError) {
    const data = err.data as { kind?: unknown } | undefined;
    if (data?.kind === "secret_missing" || data?.kind === "secret_locked") {
      return sanitizeHint(err.rawMessage ?? err.message);
    }
  }
  return err instanceof Error ? sanitizeHint(err.message) : GENERIC_HINT;
}

/** CLI initial progress placeholder frame (core cli_placeholder_frame()). */
export function isPlaceholderFrame(frame: DraftFrame): boolean {
  return frame.kind === "progress" && typeof frame.text === "string" && frame.text.includes("Generating");
}

let requestSeq = 0;
function defaultNextRequestId(): number {
  requestSeq += 1;
  return Date.now() * 1000 + requestSeq;
}

const TERMINAL_PHASES: ReadonlySet<DraftPhase> = new Set(["succeeded", "cancelled", "failed"]);

function defaultTimeoutForForm(form?: DraftForm): number {
  switch (form) {
    case "image":
      return 300_000;
    case "video":
      return 1_800_000;
    case "audio":
    case "music":
      return 600_000;
    default:
      return 125_000;
  }
}

/** CV-133: known per-platform character limits (mirrors core draft_lint). */
export const PLATFORM_CHAR_LIMITS: Readonly<Record<string, number>> = {
  x: 280,
  bluesky: 300,
  farcaster: 320,
  threads: 500,
  mastodon: 500,
  discord: 2000,
  instagram: 2200,
  linkedin: 3000,
  telegram: 4096,
  nostr: 8000,
  lemmy: 10000,
};

/**
 * CV-133: pick the tightest known limit among selected platforms so one
 * generated draft fits every destination. Unknown platforms keep their
 * label with no invented limit; empty selection yields no target.
 */
export function tightestPlatformTarget(
  platforms: readonly string[] | undefined,
): { platform?: string; charLimit?: number } {
  const ids = (platforms ?? []).map((p) => p.trim().toLowerCase()).filter(Boolean);
  if (ids.length === 0) return {};
  let best: { platform: string; charLimit: number } | null = null;
  for (const id of ids) {
    const limit = PLATFORM_CHAR_LIMITS[id];
    if (limit && (!best || limit < best.charLimit)) best = { platform: id, charLimit: limit };
  }
  return best ?? { platform: ids[0] };
}

export function createDraftSession(options: DraftSessionOptions): DraftSessionController {
  const transport = options.transport ?? defaultDraftTransport;
  const pollIntervalMs = options.pollIntervalMs ?? 120;
  const stallMs = options.stallMs ?? 3000;
  const form: DraftForm = options.form ?? "text";
  const timeoutMs = options.timeoutMs ?? defaultTimeoutForForm(form);
  const now = options.now ?? (() => Date.now());
  const nextRequestId = options.nextRequestId ?? defaultNextRequestId;

  // 私有可变状态：流式帧只写这里，绝不写外部 store/reducer。
  let requestId = 0;
  let attemptId: number | null = null;
  let draftId: string | null = null;
  let phase: DraftPhase = "idle";
  let text = "";
  let keptChars = 0;
  let frameCount = 0;
  let firstProgressMsSeen: number | null = null;
  let stalled = false;
  let terminalWire: string | undefined;
  let errorHintText: string | undefined;
  let artifacts: DraftArtifactWire[] = [];
  let progressHint: string | undefined;
  let memorySources: string[] = [];
  let currentForm: DraftForm = form;
  let startedAt = 0;
  let lastFrameAt = 0;
  let generation = 0;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let firstProgressNotified = false;
  let stallNotified = false;
  let lastCancel: DraftCancelWire | null = null;

  const snap = (): DraftSnapshot => ({
    requestId,
    attemptId,
    draftId,
    phase,
    text,
    keptChars,
    frameCount,
    firstProgressMs: firstProgressMsSeen,
    stalled,
    form: currentForm,
    ...(artifacts.length > 0 ? { artifacts: [...artifacts] } : {}),
    ...(progressHint ? { progressHint } : {}),
    ...(memorySources.length ? { memorySources: [...memorySources] } : {}),
    ...(terminalWire ? { terminal: terminalWire } : {}),
    ...(errorHintText ? { error: errorHintText } : {}),
  });

  const emitPhase = (next: DraftPhase) => {
    phase = next;
    options.onPhase?.(next, snap());
  };

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const schedule = (myGeneration: number) => {
    if (disposed || myGeneration !== generation || TERMINAL_PHASES.has(phase)) return;
    timer = setTimeout(() => {
      timer = null;
      void poll(myGeneration);
    }, pollIntervalMs);
  };

  async function settle(terminal: string, myGeneration: number): Promise<void> {
    if (myGeneration !== generation || disposed) return;
    clearTimer();
    terminalWire = terminal;
    // 终态从 status 取权威 text/kept_chars；失败时只取安全文案。
    try {
      const wire = (await transport.status({ request_id: requestId, attempt_id: attemptId ?? undefined })) as DraftStatusWire | undefined;
      if (myGeneration !== generation || disposed) return;
      if (wire && typeof wire.text === "string" && wire.text.length) text = wire.text;
      if (wire && typeof wire.kept_chars === "number") keptChars = wire.kept_chars;
      if (wire && typeof wire.attempt_id === "number") attemptId = wire.attempt_id;
      if (wire && typeof wire.draft_id === "string") draftId = wire.draft_id;
      if (wire && typeof wire.form === "string") currentForm = wire.form;
      if (wire && Array.isArray(wire.artifacts) && terminal === "succeeded") {
        artifacts = wire.artifacts;
      } else if (terminal !== "succeeded") {
        artifacts = [];
      }
      if (terminal === "failed" && wire?.error) errorHintText = sanitizeHint(wire.error);
    } catch {
      // status 不可达时保留本地已累积前缀，不误报 key/raw。
    }
    const next: DraftPhase = terminal === "succeeded" ? "succeeded" : terminal === "cancelled" ? "cancelled" : "failed";
    emitPhase(next);
    options.onTerminal?.(snap());
  }

  function fail(err: unknown, myGeneration: number): void {
    if (myGeneration !== generation || disposed || TERMINAL_PHASES.has(phase)) return;
    clearTimer();
    terminalWire = "failed";
    errorHintText = safeHintFrom(err);
    emitPhase("failed");
    options.onError?.(errorHintText, snap());
    options.onTerminal?.(snap());
  }

  async function poll(myGeneration: number): Promise<void> {
    if (disposed || myGeneration !== generation || TERMINAL_PHASES.has(phase)) return;
    try {
      const wire = (await transport.progress({ request_id: requestId })) as DraftProgressWire | undefined;
      if (disposed || myGeneration !== generation || TERMINAL_PHASES.has(phase)) return;
      const frames = Array.isArray(wire?.frames) ? wire.frames : [];
      for (const frame of frames) {
        if (typeof frame?.text === "string" && frame.text.length) {
          // Only token frames accumulate into generated text; progress frames
          // update stage display only so prompts/output stay clean.
          const placeholder = isPlaceholderFrame(frame);
          if (frame.kind === "token") {
            text += frame.text;
          } else if (frame.kind === "progress") {
            progressHint = frame.text;
          }
          frameCount += 1;
          const tick = now();
          if (!placeholder) {
            lastFrameAt = tick;
          }
          if (firstProgressMsSeen === null) {
            firstProgressMsSeen = Math.max(0, tick - startedAt);
            if (!firstProgressNotified) {
              firstProgressNotified = true;
              options.onFirstProgress?.(snap());
            }
          }
          if (!placeholder && phase !== "streaming") emitPhase("streaming");
          options.onFrame?.(frame, snap());
        }
      }
      if (wire?.terminal) {
        await settle(wire.terminal, myGeneration);
        return;
      }
      if (timeoutMs > 0 && now() - startedAt >= timeoutMs) {
        clearTimer();
        terminalWire = "failed";
        errorHintText = "Generation timed out. Existing content was kept; please retry.";
        emitPhase("failed");
        options.onError?.(errorHintText, snap());
        options.onTerminal?.(snap());
        return;
      }
      if (now() - lastFrameAt >= stallMs) {
        stalled = true;
        if (!stallNotified) {
          stallNotified = true;
          options.onStall?.(snap());
        }
      }
      schedule(myGeneration);
    } catch (err) {
      const locked = parseSecretLockedError(err);
      if (locked !== null && options.onSecretLocked) {
        if (disposed || myGeneration !== generation) return;
        clearTimer();
        emitPhase("idle");
        const resolvedId = locked.engineId || options.engineId;
        const resolvedForm = locked.form ?? form;
        options.onSecretLocked(resolvedId, {
          engineId: resolvedId,
          isMedia: locked.isMedia || (resolvedForm !== "text"),
          form: resolvedForm,
        });
        return;
      }
      fail(err, myGeneration);
    }
  }

  async function start(): Promise<void> {
    const myGeneration = ++generation;
    clearTimer();
    requestId = nextRequestId();
    attemptId = null;
    draftId = null;
    text = "";
    keptChars = 0;
    frameCount = 0;
    firstProgressMsSeen = null;
    stalled = false;
    terminalWire = undefined;
    errorHintText = undefined;
    artifacts = [];
    progressHint = undefined;
    memorySources = [];
    currentForm = form;
    firstProgressNotified = false;
    stallNotified = false;
    lastCancel = null;
    startedAt = now();
    lastFrameAt = startedAt;

    // 乐观反馈：必须在任何 await 之前同步发出（≤45ms 可见反馈）。
    emitPhase("queued");

    try {
      const ack = (await transport.generate({
        engine: options.engine,
        engine_id: options.engineId,
        one_liner: options.oneLiner,
        ...(options.persona && form === "text" ? { persona: options.persona } : {}),
        ...(options.personaId && form === "text" ? { persona_id: options.personaId } : {}),
        ...(options.projectId && form === "text" ? { project_id: options.projectId } : {}),
        ...(options.memoryEnabled !== undefined && form === "text" ? { memory_enabled: options.memoryEnabled } : {}),
        ...(form !== "text" ? { form } : {}),
        ...(options.sourceNodeId ? { source_node_id: options.sourceNodeId } : {}),
        ...(options.mediaParams ? { media_params: options.mediaParams } : {}),
        ...(options.upstreamRefs?.length ? { upstream_refs: options.upstreamRefs } : {}),
        ...(options.platform && form === "text" ? { platform: options.platform } : {}),
        ...(options.charLimit && form === "text" ? { char_limit: options.charLimit } : {}),
        request_id: requestId,
      })) as DraftAck | undefined;
      if (disposed || myGeneration !== generation) return;
      if (ack && typeof ack.request_id === "number") requestId = ack.request_id;
      if (ack && typeof ack.attempt_id === "number") attemptId = ack.attempt_id;
      if (ack && typeof ack.draft_id === "string") draftId = ack.draft_id;
      if (ack && typeof ack.form === "string") currentForm = ack.form;
      if (ack && Array.isArray(ack.memory_sources)) {
        memorySources = ack.memory_sources.filter((v): v is string => typeof v === "string");
        if (memorySources.length) progressHint = `Memory: ${memorySources.join(", ")}`;
      }
      lastFrameAt = now();
      emitPhase("waiting");
      void poll(myGeneration);
    } catch (err) {
      const locked = parseSecretLockedError(err);
      if (locked !== null && options.onSecretLocked) {
        if (disposed || myGeneration !== generation) return;
        clearTimer();
        emitPhase("idle");
        const resolvedId = locked.engineId || options.engineId;
        const resolvedForm = locked.form ?? form;
        options.onSecretLocked(resolvedId, {
          engineId: resolvedId,
          isMedia: locked.isMedia || (resolvedForm !== "text"),
          form: resolvedForm,
        });
        return;
      }
      fail(err, myGeneration);
    }
  }

  async function cancel(): Promise<DraftCancelWire> {
    if (lastCancel) return lastCancel;
    if (TERMINAL_PHASES.has(phase)) {
      lastCancel = { cancelled: false, kept_chars: keptChars, status: phase };
      return lastCancel;
    }
    generation += 1; // 使在飞 poll 失效
    clearTimer();
    let wire: DraftCancelWire | undefined;
    try {
      wire = (await transport.cancel({ request_id: requestId })) as DraftCancelWire | undefined;
    } catch {
      // 重复/终态取消在 core 幂等；即使 transport 报错也不抖落前缀。
    }
    if (typeof wire?.kept_chars === "number") keptChars = wire.kept_chars;
    lastCancel = {
      cancelled: Boolean(wire?.cancelled),
      kept_chars: keptChars,
      status: wire?.status ?? "cancelled",
    };
    terminalWire = "cancelled";
    emitPhase("cancelled");
    options.onTerminal?.(snap());
    return lastCancel;
  }

  async function retry(): Promise<void> {
    // 重试保留原输入，换 request_id → core 分配新 attempt_id；前缀留在 UI 侧由调用方决定。
    await start();
  }

  return {
    start,
    cancel,
    retry,
    snapshot: snap,
    dispose: () => {
      disposed = true;
      generation += 1;
      clearTimer();
    },
  };
}
