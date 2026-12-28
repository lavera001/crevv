// 宿主执行器客户端：15 个确定性脚本执行规格 + BYOK image_gen 独立路径。
// 成功返回 {output_path, metadata}；失败/超时/产物缺失/审计失败一律抛结构化错误，
// 错误消息带脚本名，绝不生成产物节点。BYOK 无 key 时明确提示且不出网。

import { currentInvoke, type BridgeResult } from "../bridge";
import { validateArtifactMeta, type ArtifactCategory, type ArtifactMeta, type ArtifactType } from "./pluginArtifact";
import { PLUGIN_BY_ID } from "./plugins";

export const HOST_SCRIPT_COMMAND = "plugin.host_script.run";
export const DEFAULT_HOST_SCRIPT_TIMEOUT_MS = 30_000;

export interface HostScriptInput {
  source_node_id: string;
  [key: string]: unknown;
}

export interface HostScriptParams {
  timeoutMs?: number;
  category?: ArtifactCategory;
  artifactType?: ArtifactType;
  mime?: string;
  /** BYOK image key；缺失时直接拒绝，不发起任何调用。 */
  apiKey?: string;
  /** BYOK 变体数量。 */
  n?: number;
  [key: string]: unknown;
}

export interface ScriptInvokeReply {
  ok: boolean;
  code?: number;
  message?: string;
  exit_code?: number;
  stderr?: string;
  output_path?: string;
  script_version?: string;
  mime?: string;
  metadata?: Record<string, unknown>;
  variants?: Array<{ output_path: string; metadata?: Record<string, unknown> }>;
}

export interface HostScriptResult {
  output_path: string;
  metadata: ArtifactMeta;
  variants?: HostScriptResult[];
}

export type ScriptInvoker = (command: string, args: Record<string, unknown>) => Promise<ScriptInvokeReply>;

export interface HostScriptSpec {
  readonly pluginId: string;
  /** 执行链；多脚本（渲染 + 审计）按顺序执行，最后一步产出节点。 */
  readonly scripts: readonly string[];
  readonly category: ArtifactCategory;
  readonly type: ArtifactType;
  readonly mime: string;
}

/** 15 个宿主脚本执行规格（BYOK image_gen 不在本清单内）。 */
export const HOST_SCRIPT_SPECS: readonly HostScriptSpec[] = [
  { pluginId: "audio-editing", scripts: ["ffmpeg"], category: "audio", type: "audio", mime: "audio/mpeg" },
  { pluginId: "audio-mix", scripts: ["audio_mix"], category: "audio", type: "audio", mime: "audio/wav" },
  { pluginId: "chart-visualization", scripts: ["chart_render"], category: "chart", type: "image", mime: "image/png" },
  { pluginId: "remove-bg", scripts: ["remove_bg.py"], category: "cutout", type: "image", mime: "image/png" },
  { pluginId: "skill-content-calendar-log", scripts: ["calendar_ops"], category: "calendar", type: "calendar_entry", mime: "application/json" },
  { pluginId: "card-quote", scripts: ["render_card", "card_audit"], category: "render", type: "image", mime: "image/png" },
  { pluginId: "social-carousel", scripts: ["render_card", "card_audit"], category: "render", type: "image", mime: "image/png" },
  { pluginId: "comparison-card", scripts: ["render_card", "card_audit"], category: "render", type: "image", mime: "image/png" },
  { pluginId: "data-report", scripts: ["report_render"], category: "report", type: "image", mime: "image/png" },
  { pluginId: "doc-convert", scripts: ["doc_export"], category: "document", type: "file", mime: "application/pdf" },
  { pluginId: "mindmap", scripts: ["markmap.py"], category: "mindmap", type: "image", mime: "image/png" },
  { pluginId: "poster-hero", scripts: ["render_card", "card_audit"], category: "render", type: "image", mime: "image/png" },
  { pluginId: "skill-event-calendar", scripts: ["date_engine"], category: "calendar", type: "calendar_entry", mime: "application/json" },
  { pluginId: "subtitle-translate", scripts: ["subtitle_ops"], category: "subtitle", type: "srt", mime: "application/x-subrip" },
  { pluginId: "video-reframe", scripts: ["ffmpeg"], category: "video", type: "video", mime: "video/mp4" },
];

/** 唯一 BYOK 调用路径，不计入 15 个脚本清单。 */
export const BYOK_IMAGE_SPEC: HostScriptSpec = {
  pluginId: "ai-image-gen",
  scripts: ["image_gen"],
  category: "byok-image",
  type: "image",
  mime: "image/png",
};

export type HostScriptErrorCode =
  | "unknown_script"
  | "no_key"
  | "nonzero_exit"
  | "timeout"
  | "missing_artifact"
  | "missing_version"
  | "audit_failed"
  | "invalid_metadata"
  | "invalid_variants"
  | "bridge_error";

export class HostScriptError extends Error {
  readonly scriptName: string;
  readonly code: HostScriptErrorCode;

  constructor(scriptName: string, code: HostScriptErrorCode, detail: string) {
    super(`[${scriptName}] ${detail}`);
    this.name = "HostScriptError";
    this.scriptName = scriptName;
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const defaultInvoker: ScriptInvoker = async (command, args) => {
  const reply: BridgeResult = await currentInvoke()(command, args);
  return {
    ok: reply.ok,
    code: reply.code,
    message: reply.message,
    ...(isRecord(reply.result) ? reply.result : {}),
  } as ScriptInvokeReply;
};

let invoker: ScriptInvoker = defaultInvoker;

/** 测试/宿主注入；不传时用 bridge.ts 的本地 UDS invoke。 */
export function setScriptInvoker(fn: ScriptInvoker): void {
  invoker = fn;
}

export function resetScriptInvoker(): void {
  invoker = defaultInvoker;
}

export function specForScript(scriptName: string): HostScriptSpec | undefined {
  for (const spec of HOST_SCRIPT_SPECS) {
    if (spec.scripts.includes(scriptName)) return spec;
  }
  return BYOK_IMAGE_SPEC.scripts.includes(scriptName) ? BYOK_IMAGE_SPEC : undefined;
}

export function specForPlugin(pluginId: string): HostScriptSpec | undefined {
  if (!PLUGIN_BY_ID[pluginId]) return undefined;
  return HOST_SCRIPT_SPECS.find((spec) => spec.pluginId === pluginId)
    ?? (pluginId === BYOK_IMAGE_SPEC.pluginId ? BYOK_IMAGE_SPEC : undefined);
}

async function runScriptOnce(
  scriptName: string,
  spec: HostScriptSpec,
  input: HostScriptInput,
  params: HostScriptParams,
  validate: boolean,
): Promise<HostScriptResult> {
  if (spec.pluginId === "ai-image-gen" && !String(params.apiKey ?? "").trim()) {
    throw new HostScriptError(
      scriptName,
      "no_key",
      "Configure an image key: no valid image key found for ai-image-gen; no network request sent",
    );
  }

  const timeoutMs = params.timeoutMs ?? DEFAULT_HOST_SCRIPT_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new HostScriptError(scriptName, "timeout", `Host script timed out (${timeoutMs}ms)`)),
      timeoutMs,
    );
  });

  let reply: ScriptInvokeReply;
  try {
    reply = await Promise.race([
      invoker(HOST_SCRIPT_COMMAND, { script_name: scriptName, input, params }),
      timeout,
    ]);
  } catch (error) {
    if (error instanceof HostScriptError) throw error;
    throw new HostScriptError(scriptName, "bridge_error", `Host call error: ${errorText(error)}`);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  if (!reply.ok) {
    const exit = reply.exit_code ?? reply.code ?? "unknown";
    throw new HostScriptError(
      scriptName,
      "nonzero_exit",
      `Host script failed (exit=${exit}): ${reply.message ?? reply.stderr ?? "no error details"}`,
    );
  }
  if (!String(reply.output_path ?? "").trim()) {
    throw new HostScriptError(scriptName, "missing_artifact", "Host script did not produce an artifact: output_path is missing");
  }
  if (!String(reply.script_version ?? "").trim()) {
    throw new HostScriptError(scriptName, "missing_version", "Host script did not report script_version");
  }
  if (isRecord(reply.metadata) && reply.metadata.audit_passed === false) {
    const details = JSON.stringify(reply.metadata.overflow_details ?? []);
    throw new HostScriptError(scriptName, "audit_failed", `Audit failed; no artifact node created: ${details}`);
  }

  // 公共字段由执行器回填，禁止脚本回包覆盖（防伪造 rendered / script_name）。
  const metadata = {
    ...(isRecord(reply.metadata) ? reply.metadata : {}),
    type: params.artifactType ?? spec.type,
    mime: reply.mime ?? params.mime ?? spec.mime,
    rendered: true as const,
    source_node_id: input.source_node_id,
    script_name: scriptName,
    script_version: reply.script_version,
  } as ArtifactMeta;

  // BYOK 主节点即变体 0；变体索引由执行器回填，避免脚本漏报导致无节点。
  if (spec.category === "byok-image" && metadata.variant_index === undefined) {
    metadata.variant_index = 0;
  }

  const result: HostScriptResult = { output_path: reply.output_path as string, metadata };

  // exactly-n 是硬门禁：n 显式给出时必须核对实际变体数，回包缺 variants
  // 数组时按单变体计；否则 n=2 会静默退化成 1 个节点。
  const variants = Array.isArray(reply.variants) ? reply.variants : undefined;
  if (spec.category === "byok-image" && params.n !== undefined) {
    const expected = Number(params.n);
    if (!Number.isInteger(expected) || expected < 1) {
      throw new HostScriptError(scriptName, "invalid_variants", `Variant count must be a positive integer; got ${params.n}`);
    }
    const actual = variants?.length ?? 1;
    if (actual !== expected) {
      throw new HostScriptError(
        scriptName,
        "invalid_variants",
        `Variant count mismatch: expected ${expected}, got ${actual}${variants ? "" : " (missing variants array in response)"}`,
      );
    }
  }

  if (variants) {
    result.variants = variants.map((variant, index) => {
      const candidate = {
        ...(isRecord(variant.metadata) ? variant.metadata : {}),
        ...metadata,
        variant_index: index,
      };
      const checked = validateArtifactMeta(candidate, "byok-image");
      if (!checked.ok) {
        throw new HostScriptError(scriptName, "invalid_variants", `Invalid metadata for variant ${index}: ${checked.errors.join("; ")}`);
      }
      return { output_path: variant.output_path, metadata: checked.meta };
    });
  }

  if (!validate) return result;
  const checked = validateArtifactMeta(metadata, params.category ?? spec.category);
  if (!checked.ok) {
    throw new HostScriptError(scriptName, "invalid_metadata", `Artifact metadata validation failed: ${checked.errors.join("; ")}`);
  }
  result.metadata = checked.meta;
  return result;
}

/** 单脚本入口：成功才有产物节点，任何失败均抛带脚本名的结构化错误。 */
export async function runHostScript(
  scriptName: string,
  input: HostScriptInput,
  params: HostScriptParams = {},
): Promise<HostScriptResult> {
  const spec = specForScript(scriptName);
  if (!spec) {
    throw new HostScriptError(scriptName, "unknown_script", "Unknown host script: not in the registered host script map");
  }
  return runScriptOnce(scriptName, spec, input, params, true);
}

/** 插件入口：按声明的执行链依次执行（如 render_card + card_audit），最后一步产出节点。 */
export async function runPluginScript(
  pluginId: string,
  input: HostScriptInput,
  params: HostScriptParams = {},
): Promise<HostScriptResult> {
  const spec = specForPlugin(pluginId);
  if (!spec) throw new HostScriptError(pluginId, "unknown_script", "Plugin does not declare a host script");
  let last: HostScriptResult | undefined;
  for (const scriptName of spec.scripts) {
    last = await runScriptOnce(scriptName, spec, input, params, scriptName === spec.scripts[spec.scripts.length - 1]);
  }
  if (!last) throw new HostScriptError(spec.scripts[0] ?? pluginId, "missing_artifact", "Host script chain is empty");
  return {
    ...last,
    metadata: { ...last.metadata, script_name: spec.scripts.join("+") },
  };
}

/** BYOK 变体入口：exactly n 个图片节点，variant_index=0..n-1（无 key 直接拒绝）。 */
export async function runImageGenVariants(
  input: HostScriptInput,
  params: HostScriptParams = {},
): Promise<HostScriptResult[]> {
  const first = await runHostScript("image_gen", input, params);
  return first.variants ?? [first];
}
