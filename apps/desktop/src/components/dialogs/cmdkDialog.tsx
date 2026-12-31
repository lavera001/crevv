/**
 * cmdkDialog.tsx — Command Palette（施工图 §3 #1；CV-49 D01–D02）
 * 负责：命令搜索输入、store 派生的候选列表（导航/项目/素材/canvas 节点/人设），
 * 点结果先关弹窗再按 kind 执行（nav/project/persona/studio/canvas-node）。
 * 不负责：真实执行桥接；不负责外壳与关闭路径（Modal）。
 * 存在理由：⌘/Ctrl+K 与侧栏入口共用本 dialog；结果可执行才满足清单 D02。
 */
import { useState } from "react";
import { spacing } from "../../tokens";
import { NAV_GROUPS, type PageId } from "../../nav";
import { useWorkbenchData, useWorkbenchDispatch } from "../state/WorkbenchProvider";
import { navigateTo, navigateWithStore } from "../navigate";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogEmpty, type DialogProps } from "./bits";

type Candidate = { kind: string; title: string; sub: string; action: string };

const TYPE_LABELS: Record<string, string> = {
  write: "Draft", picture: "Picture", video: "Video", audio: "Audio", music: "Music", memory: "Memory",
};
const labelForType = (type: string) => TYPE_LABELS[type] ?? type;

export function CmdkDialog({ onClose, empty, payload: _payload }: DialogProps) {
  const data = useWorkbenchData();
  const dispatch = useWorkbenchDispatch();
  const [query, setQuery] = useState("");

  // 原型 L7180–L7188 的来源顺序：10 页 → 当前 workspace 项目 → library →
  // 当前 canvas board 节点 → 全部 personas；过滤后取前 14 条。
  const board = data.canvas.boards.find((b) => b.id === data.canvas.activeBoardId) ?? data.canvas.boards[0];
  const all: Candidate[] = [
    ...NAV_GROUPS.flatMap((group) => group.items).map((item) => ({
      kind: "Page", title: `Go to ${item.label}`, sub: "Navigation", action: `nav:${item.id}`,
    })),
    ...data.projects
      .slice()
      .sort((a, b) => Number(b.workspaceId === data.activeWorkspaceId) - Number(a.workspaceId === data.activeWorkspaceId))
      .map((p) => {
        const ws = data.workspaces.find((w) => w.id === p.workspaceId);
        return { kind: "Project", title: p.name, sub: ws ? `Open Project · ${ws.name}` : "Open Project", action: `project:${p.id}` };
      }),
    ...data.library.map((it) => ({
      kind: labelForType(it.type), title: it.title, sub: "Open in Studio", action: `studio:${it.id}`,
    })),
    ...(board?.nodes ?? []).map((node) => ({
      kind: "Canvas Node", title: node.title, sub: `Focus on ${board.name}`, action: `canvas-node:${node.id}`,
    })),
    ...data.personas.map((p) => ({
      kind: "Persona", title: `Switch to ${p.name}`, sub: p.tagline ?? "", action: `persona:${p.id}`,
    })),
  ];
  const q = query.trim().toLowerCase();
  const matches = empty
    ? []
    : all.filter((item) => `${item.kind} ${item.title} ${item.sub}`.toLowerCase().includes(q)).slice(0, 14);

  const run = (action: string) => {
    const [kind, ...rest] = action.split(":");
    const value = rest.join(":");
    onClose();
    if (kind === "nav") {
      navigateWithStore(dispatch, value as PageId);
    } else if (kind === "project") {
      dispatch({ type: "project/switch", projectId: value, nav: "project" });
      navigateTo("project");
    } else if (kind === "persona") {
      dispatch({ type: "persona/setActive", personaId: value });
    } else if (kind === "studio") {
      // 原型 L9609：picture 走图库；其余所有类型（含 write/video/audio/music）
      // 都把标题/正文写入 studio，mode 设为素材类型，不写任何媒体槽位。
      const asset = data.library.find((a) => a.id === value);
      if (!asset) return;
      dispatch({ type: "studio/setMode", mode: (asset.type === "picture" ? "picture" : asset.type) as "write" | "picture" | "video" | "audio" | "music" });
      if (asset.type === "picture") {
        dispatch({ type: "asset/toStudio", assetId: value, slot: "pic" });
      } else {
        dispatch({ type: "studio/setContent", title: asset.title, body: asset.body });
      }
      navigateWithStore(dispatch, "studio");
    } else if (kind === "canvas-node") {
      const target = data.canvas.boards.find((b) => (b.nodes ?? []).some((n) => n.id === value));
      if (target) {
        dispatch({ type: "canvas/setActiveBoard", boardId: target.id });
        dispatch({ type: "canvas/selectNodes", boardId: target.id, nodeIds: [value] });
      }
      navigateWithStore(dispatch, "canvas");
    }
  };

  return (
    <Modal id="cmdkDialog" title={DIALOG_TITLES.cmdkDialog} wide onClose={onClose}>
      <input
        className="input"
        data-testid="cmdk-query"
        aria-label="Search commands"
        placeholder="Search pages, projects, assets, personas..."
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        style={{ marginBottom: spacing.md }}
      />
      {matches.length ? (
        <div data-testid="cmdk-results" style={{ display: "grid", gap: spacing.sm }}>
          {matches.map((item, index) => (
            <button
              key={`${item.action}-${index}`}
              type="button"
              className="cmdk-result-btn"
              data-testid={`cmdk-action-${item.action.replace(/[^a-zA-Z0-9-:]/g, "-")}`}
              data-cmdk-action={item.action}
              onClick={() => run(item.action)}
            >
              <span>
                <strong style={{ fontSize: 13.5 }}>{item.title}</strong>
                <span style={{ display: "block", fontSize: 11.5, color: "var(--ink-muted)" }}>{item.sub}</span>
              </span>
              <span style={{ fontSize: 11, color: "var(--ink-muted)" }}>{item.kind}</span>
            </button>
          ))}
        </div>
      ) : (
        <DialogEmpty id="cmdk-empty">No matching commands.</DialogEmpty>
      )}
    </Modal>
  );
}
