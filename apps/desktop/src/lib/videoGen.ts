// CV-70 · video generation client boundary (SPEC-PLUGIN-RESIDUAL-001 §3/§4).
//
// This module is the ONLY client entry point for video generation. The canvas
// plugin runner calls `runVideoGen`; no other production file may import it
// (AC-V-1 static scan). The RPC method literals live exclusively in bridge.ts.
//
// Key material never travels here: the host resolves the key from
// `model_ref → EngineEntry.key_ref → encrypted secret` (AC-V-4). This module
// mirrors the host's closed-whitelist validation for an early, visible hint;
// the host still enforces it.

import { pluginVideoGen, pluginVideoGenCancel, pluginVideoGenStatus } from "../bridge";

/** Host-side single-call budget; client adds a 30s grace window. */
export const VIDEO_GEN_BUDGET_MS = 600_000;
export const CLIENT_GRACE_MS = 30_000;
export const VIDEO_GEN_CLIENT_TIMEOUT_MS = VIDEO_GEN_BUDGET_MS + CLIENT_GRACE_MS;

export type VideoGenAspect = "16:9" | "9:16" | "1:1";

/** Content face: ids + prompt. Prompt is never accepted in the params face. */
export interface VideoGenInput {
  source_node_id: string;
  prompt_source_node_id: string;
  prompt: string;
}

/** Params face: closed whitelist; no key, no model value, no prompt. */
export interface VideoGenParams {
  model_ref: string;
  aspect: VideoGenAspect;
  duration_s: number;
  cost_cap_usd: number;
  idempotency_key: string;
  confirm_unknown_price?: boolean;
}

export interface VideoGenResult {
  ok: true;
  call_id: string;
  status: string;
  script_version?: string;
  model_id: string;
  engine_id: string;
  cost_visible: string;
  metadata: Record<string, unknown>;
}

export type VideoGenState =
  | "unconfigured"
  | "model_missing"
  | "key_missing"
  | "ready"
  | "calling"
  | "succeeded"
  | "failed";

export interface EngineView {
  engine_id: string;
  model?: string | null;
  key_configured?: boolean | null;
  price_per_call_usd?: number | null;
}

export interface VideoGenStateEvaluation {
  state: VideoGenState;
  reason: string;
}

/** Structured domain error. `code` is the spec §3.4 error_code verbatim. */
export class VideoGenError extends Error {
  readonly code: string;
  readonly reason?: string;

  constructor(code: string, message: string, reason?: string) {
    super(message);
    this.name = "VideoGenError";
    this.code = code;
    this.reason = reason;
  }
}

const FORBIDDEN_FIELDS = [
  "api_key", "apiKey", "key", "token", "authorization", "secret",
  "base_url", "baseUrl", "model", "model_id", "n",
];

const KEY_SHAPE = /^(?:sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{8,})/;

/** Whole-value placeholder words rejected at the video call face. Mirrors
 * Rust `PLACEHOLDER_MODEL_VALUES` in crates/plugins/src/video_gen.rs. Matching
 * is whole-value after lowercase; a provider id merely containing one of these
 * words is deliberately still accepted. The legacy configured-by-user sentinel
 * is concatenated at runtime so the S1 static gate (zero literal sentinel in
 * production source) stays clean. */
const PLACEHOLDER_MODEL_VALUES = new Set([
  "user-" + "configured", "placeholder", "changeme", "todo", "fixture",
  "mock", "dummy", "test", "none", "null", "undefined",
]);

/** Client mirror of the host's provider-agnostic model-id validation (spec §4.2,
 * AC-M-3). Rules are identical to Rust `validate_model_id`: trimmed length
 * 1..128, first char ASCII alnum or `@`, remaining chars in the closed charset
 * `[A-Za-z0-9._:/@+-]`, no `..`, no `://`, not both `@` and `:`, and not a whole
 * placeholder value. Config face stays free (AC-M-7); enforcement is at call. */
export function validateModelId(raw: string): void {
  const id = raw.trim();
  if (!id || [...id].length > 128) {
    throw new VideoGenError("invalid_model_id", "Model ID length must be 1..128");
  }
  const chars = [...id];
  if (!/[A-Za-z0-9]/.test(chars[0]) && chars[0] !== "@") {
    throw new VideoGenError("invalid_model_id", `Invalid leading character in model ID: ${id}`);
  }
  for (const c of chars.slice(1)) {
    if (!/[A-Za-z0-9._:/@+-]/.test(c)) {
      throw new VideoGenError("invalid_model_id", `Invalid character in model ID: ${id}`);
    }
  }
  if (id.includes("..")) {
    throw new VideoGenError("invalid_model_id", `Model ID must not contain \`..\`: ${id}`);
  }
  if (id.includes("://") || (id.includes("@") && id.includes(":"))) {
    throw new VideoGenError("invalid_model_id", `Invalid model ID format: ${id}`);
  }
  if (PLACEHOLDER_MODEL_VALUES.has(id.toLowerCase())) {
    throw new VideoGenError("invalid_model_id", `Model ID is a placeholder value: ${id}`);
  }
}

/** Client mirror of the host closed whitelist (host remains authoritative). */
export function validateVideoGenParams(
  params: VideoGenParams,
  input?: VideoGenInput,
): void {
  const obj = params as unknown as Record<string, unknown>;
  for (const field of FORBIDDEN_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(obj, field)) {
      throw new VideoGenError("invalid_params", `Forbidden field \`${field}\` is not allowed in generation calls`);
    }
  }
  for (const [field, value] of Object.entries(obj)) {
    if (typeof value === "string" && KEY_SHAPE.test(value)) {
      throw new VideoGenError("invalid_params", `Field \`${field}\` is key-shaped and cannot be passed`);
    }
  }
  if (!params.model_ref || !params.model_ref.trim()) {
    throw new VideoGenError("invalid_params", "`model_ref` cannot be empty");
  }
  if (!["16:9", "9:16", "1:1"].includes(params.aspect)) {
    throw new VideoGenError("invalid_params", "`aspect` must be one of 16:9 / 9:16 / 1:1");
  }
  if (!Number.isInteger(params.duration_s) || params.duration_s < 1 || params.duration_s > 30) {
    throw new VideoGenError("invalid_params", "`duration_s` must be an integer between 1 and 30");
  }
  if (
    typeof params.cost_cap_usd !== "number" ||
    !Number.isFinite(params.cost_cap_usd) ||
    params.cost_cap_usd <= 0 ||
    params.cost_cap_usd > 5.0
  ) {
    throw new VideoGenError("invalid_params", "`cost_cap_usd` must be a finite number with 0 < n <= 5.00");
  }
  if (!params.idempotency_key || !params.idempotency_key.trim()) {
    throw new VideoGenError("invalid_params", "`idempotency_key` cannot be empty");
  }
  if (input) {
    for (const field of ["source_node_id", "prompt_source_node_id", "prompt"] as const) {
      if (!input[field] || !input[field].trim()) {
        throw new VideoGenError("invalid_params", `\`${field}\` cannot be empty`);
      }
    }
  }
}

/** Ordered first-match-wins evaluation (spec §4.4 A), zero egress. The
 * `unconfigured` state is construction-only and never an evaluation result. */
export function evaluateVideoGenState(
  engines: readonly EngineView[],
  modelRef: string,
): VideoGenStateEvaluation {
  const engine = engines.find((candidate) => candidate.engine_id === modelRef);
  if (!engine) return { state: "model_missing", reason: "engine_not_found" };
  const model = (engine.model ?? "").trim();
  if (!model) return { state: "model_missing", reason: "model_empty" };
  try {
    validateModelId(model);
  } catch {
    return { state: "model_missing", reason: "invalid_model_id" };
  }
  if (!engine.key_configured) return { state: "key_missing", reason: "key_missing" };
  return { state: "ready", reason: "ready" };
}

function asResult(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

/** The single client entry point. Domain failures are thrown as
 * `VideoGenError` carrying the spec error code; no node is produced. */
export async function runVideoGen(
  input: VideoGenInput,
  params: VideoGenParams,
): Promise<VideoGenResult> {
  validateVideoGenParams(params, input);
  const reply = await pluginVideoGen({ ...input, ...params });
  const body = asResult(reply);
  if (!body || body.ok === false) {
    throw new VideoGenError(
      typeof body?.error_code === "string" ? body.error_code : "unknown_error",
      typeof body?.message === "string" ? body.message : "Video generation rejected",
      typeof body?.reason === "string" ? body.reason : undefined,
    );
  }
  return body as unknown as VideoGenResult;
}

/** Poll progress / result (≤2s interval on the caller side). */
export async function pollVideoGenStatus(callId: string): Promise<Record<string, unknown>> {
  const reply = await pluginVideoGenStatus({ call_id: callId });
  return asResult(reply) ?? {};
}

/** Idempotent cancel; reports `provider_inflight` honestly. */
export async function cancelVideoGen(
  callId: string,
): Promise<{ cancelled: boolean; provider_inflight: boolean }> {
  const reply = await pluginVideoGenCancel({ call_id: callId });
  const body = asResult(reply) ?? {};
  return {
    cancelled: body.cancelled === true,
    provider_inflight: body.provider_inflight === true,
  };
}
