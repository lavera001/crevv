// 首批插件定义清单：id / 名称 / key 依赖 / 类别 / 优先级 / 平台能力标记。
// 产物类别字段直接指向 metadata 契约，宿主执行器据此校验产物节点。

import type { ArtifactCategory } from "./pluginArtifact";

/** 选题闭环本批新增三类 key：hotspot / account / video；none 仍为无 key 本地执行。 */
export type PluginKey = "image" | "none" | "hotspot" | "account" | "video";

export type PluginCategory =
  | "byok"
  | "audio"
  | "chart"
  | "cutout"
  | "calendar"
  | "render"
  | "report"
  | "platform"
  | "mindmap"
  | "subtitle"
  | "video";

export interface PluginDefinition {
  readonly id: string;
  readonly name: string;
  readonly key: PluginKey;
  readonly category: PluginCategory;
  readonly artifactCategory: ArtifactCategory;
  readonly lowPriority: boolean;
  /** 平台内建导出能力，不作为独立插件条目展示。 */
  readonly platformCapability: boolean;
  /** 更名前 id（仅 social-carousel）；新代码一律不得再使用旧 id。 */
  readonly legacyId?: string;
}

export const PLUGIN_DEFINITIONS: readonly PluginDefinition[] = [
  { id: "ai-image-gen", name: "AI Image Generator", key: "image", category: "byok", artifactCategory: "byok-image", lowPriority: false, platformCapability: false },
  { id: "audio-editing", name: "Audio Editing", key: "none", category: "audio", artifactCategory: "audio", lowPriority: true, platformCapability: false },
  { id: "audio-mix", name: "Audio Mix", key: "none", category: "audio", artifactCategory: "audio", lowPriority: true, platformCapability: false },
  { id: "chart-visualization", name: "Chart Visualization", key: "none", category: "chart", artifactCategory: "chart", lowPriority: false, platformCapability: false },
  { id: "remove-bg", name: "Remove Background", key: "none", category: "cutout", artifactCategory: "cutout", lowPriority: false, platformCapability: false },
  { id: "skill-content-calendar-log", name: "Content Calendar Ledger", key: "none", category: "calendar", artifactCategory: "calendar", lowPriority: false, platformCapability: false },
  { id: "card-quote", name: "Quote Card", key: "none", category: "render", artifactCategory: "render", lowPriority: false, platformCapability: false },
  { id: "social-carousel", name: "Social Carousel", key: "none", category: "render", artifactCategory: "render", lowPriority: false, platformCapability: false, legacyId: "card-xiaohongshu" },
  { id: "comparison-card", name: "Comparison Card", key: "none", category: "render", artifactCategory: "render", lowPriority: false, platformCapability: false },
  { id: "data-report", name: "Data Report", key: "none", category: "report", artifactCategory: "report", lowPriority: false, platformCapability: false },
  { id: "doc-convert", name: "Document Export", key: "none", category: "platform", artifactCategory: "document", lowPriority: false, platformCapability: true },
  { id: "mindmap", name: "Mind Map", key: "none", category: "mindmap", artifactCategory: "mindmap", lowPriority: true, platformCapability: false },
  { id: "poster-hero", name: "Hero Poster", key: "none", category: "render", artifactCategory: "render", lowPriority: false, platformCapability: false },
  { id: "skill-event-calendar", name: "Event Calendar", key: "none", category: "calendar", artifactCategory: "calendar", lowPriority: false, platformCapability: false },
  { id: "subtitle-translate", name: "Subtitle & Translation", key: "none", category: "subtitle", artifactCategory: "subtitle", lowPriority: false, platformCapability: false },
  { id: "video-reframe", name: "Video Reframe", key: "none", category: "video", artifactCategory: "video", lowPriority: false, platformCapability: false },
  // CV-70: the only BYOK model-generation video entry. `video-reframe` stays
  // `key:"none"` (deterministic ffmpeg transform, not a model call).
  { id: "ai-video-gen", name: "AI Video Generator", key: "video", category: "video", artifactCategory: "video", lowPriority: false, platformCapability: false },
];

export const PLUGIN_IDS: readonly string[] = PLUGIN_DEFINITIONS.map((plugin) => plugin.id);

export const PLUGIN_BY_ID: Readonly<Record<string, PluginDefinition>> =
  Object.fromEntries(PLUGIN_DEFINITIONS.map((plugin) => [plugin.id, plugin]));

/** 15 个独立插件（doc-convert 是平台能力，不单列）。 */
export const STANDALONE_PLUGIN_IDS: readonly string[] = PLUGIN_DEFINITIONS
  .filter((plugin) => !plugin.platformCapability)
  .map((plugin) => plugin.id);

/** 更名前的 id，仅供兼容检查；新代码不得作为插件 id 使用。 */
export const LEGACY_PLUGIN_IDS: readonly string[] = PLUGIN_DEFINITIONS
  .flatMap((plugin) => (plugin.legacyId ? [plugin.legacyId] : []));

export function getPluginDefinition(id: string): PluginDefinition | undefined {
  return PLUGIN_BY_ID[id];
}
