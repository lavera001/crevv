// 画布内插件执行桥：把阶段 A 的宿主执行结果转成画布产物节点。
// 硬门禁：assertArtifactMeta 校验通过且 rendered===true 才允许插入节点；
// 任何失败返回结构化错误，不产出半条节点。BYOK 变体只走 runImageGenVariants。

import type { CanvasNode } from "../bridge-contract.draft";
import { assertArtifactMeta } from "./pluginArtifact";
import { PLUGIN_BY_ID } from "./plugins";
import { runImageGenVariants, runPluginScript, type HostScriptResult } from "./hostScript";

export interface CanvasPluginOptions {
  /** BYOK image key；为空时宿主执行器会明确拒绝，不出网。 */
  apiKey?: string;
  /** BYOK 变体数；exactly-n 由 runImageGenVariants 保证。 */
  n?: number;
  timeoutMs?: number;
}

export type CanvasPluginOutcome =
  | { ok: true; nodes: CanvasNode[]; scriptName: string }
  | { ok: false; nodes: []; error: string };

let artifactSeq = 0;

function artifactKind(type: string): CanvasNode["kind"] {
  switch (type) {
    case "image": return "picture";
    case "audio": return "audio";
    case "video": return "video";
    default: return "write";
  }
}

/** metadata 校验通过才构造节点；source_node_id 始终指向输入节点。 */
export function artifactToCanvasNode(
  source: CanvasNode,
  result: HostScriptResult,
  pluginId: string,
  index = 0,
): CanvasNode {
  const definition = PLUGIN_BY_ID[pluginId];
  if (!definition) throw new Error(`未知插件：${pluginId}`);
  const meta = assertArtifactMeta(result.metadata, definition.artifactCategory);
  if (meta.rendered !== true) throw new Error(`[${pluginId}] 产物未由宿主脚本生成，不得插入节点`);
  artifactSeq += 1;
  return {
    id: `art-${pluginId}-${artifactSeq}`,
    kind: artifactKind(meta.type),
    title: `${definition.name} · ${index + 1}`,
    x: source.x + (source.w || 260) + 90,
    y: source.y + index * 44,
    w: 260,
    locked: false,
    version: meta.script_version,
    body: `${meta.type} · ${meta.mime} · ${result.output_path}`,
    locks: [],
    source_node_id: source.id,
    artifactMeta: meta as unknown as Record<string, unknown>,
  };
}

/** 选中节点 → 插件 → 产物节点；失败不修改画布。 */
export async function runCanvasPlugin(
  pluginId: string,
  source: CanvasNode,
  options: CanvasPluginOptions = {},
): Promise<CanvasPluginOutcome> {
  try {
    const definition = PLUGIN_BY_ID[pluginId];
    if (!definition) return { ok: false, nodes: [], error: `未知插件：${pluginId}` };
    const input = { source_node_id: source.id };
    let results: HostScriptResult[];
    if (pluginId === "ai-image-gen") {
      results = await runImageGenVariants(input, {
        apiKey: options.apiKey,
        n: options.n ?? 1,
        timeoutMs: options.timeoutMs,
      });
    } else {
      results = [await runPluginScript(pluginId, input, { timeoutMs: options.timeoutMs })];
    }
    const nodes = results.map((result, index) => artifactToCanvasNode(source, result, pluginId, index));
    return { ok: true, nodes, scriptName: results[0]?.metadata.script_name ?? "" };
  } catch (error) {
    return { ok: false, nodes: [], error: error instanceof Error ? error.message : String(error) };
  }
}
