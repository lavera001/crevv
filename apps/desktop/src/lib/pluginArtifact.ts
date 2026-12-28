// 产物节点 metadata 统一契约（SPEC-PLUGIN-FIRST16-001 v0.3 §2.1）。
//
// 公共字段由所有宿主执行产物共享；按类别追加字段由运行时校验器强制。
// 校验失败返回具体缺字段名，不静默吞掉；rendered!==true 或审计失败一律
// 不得生成产物节点。

export type ArtifactType = "image" | "audio" | "video" | "srt" | "calendar_entry" | "file";

/** §2.1 的 8 个类别 + 3 个本规格其它产物的类别（报告/文档/BYOK 图像）。 */
export type ArtifactCategory =
  | "render"
  | "mindmap"
  | "cutout"
  | "audio"
  | "video"
  | "subtitle"
  | "calendar"
  | "chart"
  | "report"
  | "document"
  | "byok-image";

export interface ArtifactDimensions {
  width: number;
  height: number;
  aspect?: string;
}

export interface OverflowDetail {
  element: string;
  side: "left" | "right" | "top" | "bottom";
  overflow_px: number;
}

export interface ArtifactMeta {
  type: ArtifactType;
  mime: string;
  rendered: true;
  source_node_id: string;
  script_name: string;
  script_version: string;
  // 渲染类
  dimensions?: ArtifactDimensions;
  audit_passed?: boolean;
  overflow_details?: OverflowDetail[];
  font_stack?: string[];
  pages?: number;
  qr_code_detected?: boolean;
  // 抠图类
  rembg_model?: string;
  alpha_channel?: true;
  edge_opacity_max?: number;
  // 音频 / 视频类
  duration_ms?: number;
  codec?: string;
  aspect?: string;
  // 字幕类
  timecode_preserved?: true;
  languages?: string[];
  // 日历类
  entries?: unknown[];
  timezone?: string;
  // 图表类
  chart_type?: string;
  fallback_used?: boolean;
  // BYOK 图像类
  model?: string;
  variant_index?: number;
  // ── 选题闭环增量（规格 §2.2 / fix1 R9，只追加不放宽 rendered 语义）────────
  /** 宿主执行 vs 模型生成区分机制；C 段渲染产物固定 host_script。 */
  generation_mode?: "host_script" | "model" | "mixed";
  /** C 段产物指向 B 段 schema 节点。 */
  schema_node_id?: string;
  /** 可编辑成品标记（非静态死图）。 */
  editable?: boolean;
  /** 数据缺口标记数组；推广口径/未验证样本标 unverified。 */
  data_gap?: Array<{ gap: true; field: string; reason: string }>;
  unverified?: true;
  /** 断点续跑状态（只落节点 metadata，不接 localStorage）。 */
  resume_state?: { completed_units: string[]; failed_units: string[] };
  /** 模型来源字段（generation_mode=model|mixed 必带）。 */
  model_id?: string;
  prompt_source_node_id?: string;
  /** 调用通道审计；本批仅 user_direct。 */
  key_channel_used?: "user_direct";
}

export type ArtifactValidation =
  | { ok: true; meta: ArtifactMeta }
  | { ok: false; missingFields: string[]; errors: string[] };

const ARTIFACT_TYPES: readonly ArtifactType[] = [
  "image", "audio", "video", "srt", "calendar_entry", "file",
];

const COMMON_FIELDS: readonly string[] = [
  "type", "mime", "rendered", "source_node_id", "script_name", "script_version",
];

/**
 * 按类别追加的字段。脑图类只有 dimensions（script_name/script_version 已在
 * 公共字段），**不要求** audit_passed / overflow_details / font_stack。
 */
export const CATEGORY_FIELDS: Readonly<Record<ArtifactCategory, readonly string[]>> = {
  render: ["dimensions", "audit_passed", "overflow_details", "font_stack"],
  mindmap: ["dimensions"],
  cutout: ["rembg_model", "alpha_channel", "edge_opacity_max"],
  audio: ["duration_ms", "codec"],
  video: ["aspect", "duration_ms", "codec"],
  subtitle: ["timecode_preserved", "languages"],
  calendar: ["entries", "timezone"],
  chart: ["chart_type", "fallback_used"],
  // 报告/文档/BYOK：AC-DR-3 / AC-DC-2 / AC-IMG-2..4 的增量字段。
  report: [],
  document: [],
  "byok-image": ["model", "variant_index"],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fieldProblem(field: string, value: unknown): string | undefined {
  switch (field) {
    case "rendered":
    case "alpha_channel":
    case "timecode_preserved":
      return value === true ? undefined : `${field} must be true`;
    case "audit_passed":
    case "fallback_used":
    case "qr_code_detected":
      return typeof value === "boolean" ? undefined : `${field} must be a boolean`;
    case "dimensions": {
      if (!isRecord(value)) return "dimensions must be a {width,height} object";
      const { width, height } = value;
      if (!Number.isFinite(width) || (width as number) <= 0 || !Number.isFinite(height) || (height as number) <= 0) {
        return "dimensions.width/height must be positive numbers";
      }
      return undefined;
    }
    case "overflow_details":
    case "font_stack":
    case "languages":
    case "entries":
      return Array.isArray(value) ? undefined : `${field} must be an array`;
    case "edge_opacity_max":
      return typeof value === "number" && Number.isFinite(value) && value < 1.0
        ? undefined
        : "edge_opacity_max must be a number less than 1.0";
    case "duration_ms":
      return typeof value === "number" && Number.isFinite(value) && value >= 0
        ? undefined
        : "duration_ms must be a non-negative number";
    case "variant_index":
      return Number.isInteger(value) && (value as number) >= 0
        ? undefined
        : "variant_index must be a non-negative integer";
    case "pages":
      return Number.isInteger(value) && (value as number) >= 1 ? undefined : "pages must be a positive integer";
    case "type":
      return typeof value === "string" && ARTIFACT_TYPES.includes(value as ArtifactType)
        ? undefined
        : "type must be a valid artifact type";
    default:
      return typeof value === "string" && value.trim().length > 0
        ? undefined
        : `${field} must be a non-empty string`;
  }
}

/** 校验产物 metadata；失败时 missingFields 给出具体字段名。 */
export function validateArtifactMeta(meta: unknown, category: ArtifactCategory): ArtifactValidation {
  if (!isRecord(meta)) {
    return {
      ok: false,
      missingFields: [...COMMON_FIELDS, ...CATEGORY_FIELDS[category]],
      errors: ["metadata must be an object"],
    };
  }
  // 审计失败是硬门禁：任何类别都不得生成产物节点。
  if (meta.audit_passed === false) {
    return {
      ok: false,
      missingFields: ["audit_passed"],
      errors: ["audit_passed=false: audit failed; artifact node cannot be created"],
    };
  }
  const required = [...COMMON_FIELDS, ...CATEGORY_FIELDS[category]];
  const missingFields: string[] = [];
  const errors: string[] = [];
  for (const field of required) {
    if (!Object.prototype.hasOwnProperty.call(meta, field)) {
      missingFields.push(field);
      errors.push(`Missing required field: ${field}`);
      continue;
    }
    const problem = fieldProblem(field, meta[field]);
    if (problem) {
      missingFields.push(field);
      errors.push(problem);
    }
  }
  if (missingFields.length > 0) return { ok: false, missingFields, errors };
  return { ok: true, meta: meta as unknown as ArtifactMeta };
}

export class ArtifactValidationError extends Error {
  readonly missingFields: string[];
  readonly errors: string[];

  constructor(result: Extract<ArtifactValidation, { ok: false }>) {
    super(`Artifact metadata validation failed: ${result.errors.join("; ")}`);
    this.name = "ArtifactValidationError";
    this.missingFields = result.missingFields;
    this.errors = result.errors;
  }
}

/** 节点提交前的 lint 入口：失败直接抛，绝不静默吞掉。 */
export function assertArtifactMeta(meta: unknown, category: ArtifactCategory): ArtifactMeta {
  const result = validateArtifactMeta(meta, category);
  if (!result.ok) throw new ArtifactValidationError(result);
  return result.meta;
}
