/**
 * workspaceDialog.tsx — Persona & Projects（原型 openWorkspaceModal 移植，CV-48）
 *
 * 负责：F01 + F13–F18。Switch Persona 列表（点行切换 Space 并带过去第一个项目，
 * 关弹窗）、Create New Persona（建后即切，toast）、Projects in <space> 列表
 * （改名输入即写回、Open/Active、多于一个项目时可删除）、Create New Project
 * （建项目并打开，toast）。数据与写回全部走 workbench store（workspace/create、
 * project/create|rename|delete、workspace/switch、project/switch）。
 * 不负责：真实 bridge（mock 数据层）；外壳与关闭路径（Modal）。
 * 存在理由：CV-46 盘点时弹窗里只有示例两行（F01「部分」）；本版按原型
 * openWorkspaceModal 的结构与行为 1:1 重建，原型没有的邀请按钮一并移除。
 */

import { useEffect, useState, type CSSProperties } from "react";
import { readAuthState } from "../AuthGate";
import { navigateTo } from "../navigate";
import { UiIcon, type UiIconName } from "../icons";
import { useWorkbenchData, useWorkbenchDispatch, useWorkbenchUi } from "../state/WorkbenchProvider";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import type { DialogProps } from "./bits";

export function WorkspaceDialog({ onClose }: DialogProps) {
  const data = useWorkbenchData();
  const dispatch = useWorkbenchDispatch();
  const ui = useWorkbenchUi();
  const [newWsName, setNewWsName] = useState("");
  const [newProjectName, setNewProjectName] = useState("");

  // S07：仅当经 #sidebarNewProjectBtn 传入 focusField 时，挂载后 60ms 聚焦新建项目输入框。
  useEffect(() => {
    if (ui.dialogPayload?.focusField !== "newProjectNameInput") return;
    const timer = setTimeout(() => {
      document.getElementById("newProjectNameInput")?.focus();
    }, 60);
    return () => clearTimeout(timer);
  }, [ui.dialogPayload]);

  const activeWorkspace = data.workspaces.find((ws) => ws.id === data.activeWorkspaceId) ?? data.workspaces[0];
  const wsProjects = data.projects.filter((p) => p.workspaceId === data.activeWorkspaceId);

  const handleSwitchWorkspace = (workspaceId: string) => {
    if (workspaceId !== data.activeWorkspaceId) {
      dispatch({ type: "workspace/switch", workspaceId });
      const first = data.projects.find((p) => p.workspaceId === workspaceId);
      if (first) dispatch({ type: "project/switch", projectId: first.id });
    }
    onClose();
  };

  const handleCreateWorkspace = () => {
    const name = newWsName.trim();
    if (!name) return;
    const auth = readAuthState();
    dispatch({
      type: "workspace/create",
      name,
      ownerName: auth.user.name,
      ownerEmail: auth.user.email,
    });
    setNewWsName("");
    dispatch({ type: "ui/toast", text: `Created persona "${name}"` });
  };

  const handleCreateProject = () => {
    const name = newProjectName.trim();
    if (!name) return;
    dispatch({ type: "project/create", name });
    setNewProjectName("");
    onClose();
    // 参考 launchProjectSpaceFromValues 尾部：setNav('project') + toast。
    navigateTo("project");
    dispatch({ type: "ui/toast", text: `Created & opened project: "${name}"` });
  };

  return (
    <Modal id="workspaceDialog" title={DIALOG_TITLES.workspaceDialog} onClose={onClose}>
      <div className="od-stack" style={{ "--od-gap": "14px" } as CSSProperties}>
        <div>
          <div className="field-label">Switch Persona</div>
          <div className="od-stack" style={{ "--od-gap": "8px" } as CSSProperties}>
            {data.workspaces.map((ws) => {
              const isActive = ws.id === data.activeWorkspaceId;
              return (
              <button
                key={ws.id}
                type="button"
                className={`card-subtle od-row${isActive ? " active" : ""}`}
                data-testid={`workspace-switch-${ws.id}`}
                data-switch-workspace={ws.id}
                aria-pressed={isActive}
                style={{
                  justifyContent: "space-between",
                  width: "100%",
                  textAlign: "left",
                  ...(isActive
                    ? { borderColor: "var(--sky-selected)", background: "var(--sky-soft)" }
                    : null),
                } as CSSProperties}
                onClick={() => handleSwitchWorkspace(ws.id)}
              >
                <div className="od-row">
                  <span className="ws-avatar">{ws.initial}</span>
                  <div>
                    <strong>{ws.name}</strong>
                    <div style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                      {ws.kind} · {ws.members.length} member(s)
                    </div>
                  </div>
                </div>
                {isActive ? <span className="badge-pill badge-active">Active</span> : null}
              </button>
              );
            })}
          </div>
        </div>

        <div className="card-subtle od-stack" style={{ "--od-gap": "8px" } as CSSProperties}>
          <div className="field-label">Create New Persona</div>
          <div className="od-row">
            <input
              className="input"
              id="newWsNameInput"
              data-testid="newWsNameInput"
              type="text"
              placeholder="e.g. Film Production Team"
              value={newWsName}
              onChange={(event) => setNewWsName(event.target.value)}
            />
            <button type="button" className="pill-btn pill-light pill-sm" id="createWorkspaceBtn" data-testid="createWorkspaceBtn" onClick={handleCreateWorkspace}>
              Add Persona
            </button>
          </div>
        </div>

        <div>
          <div className="field-label">
            Projects in {activeWorkspace?.name ?? "workspace"} ({wsProjects.length})
          </div>
          <div className="od-stack" style={{ "--od-gap": "6px" } as CSSProperties}>
            {wsProjects.length === 0 ? (
              <div className="card-subtle" data-testid="workspace-projects-empty" style={{ fontSize: 12.5, color: "var(--ink-muted)" }}>
                No projects in this Persona yet — create one below.
              </div>
            ) : null}
            {wsProjects.map((p) => (
              <div
                key={p.id}
                className="card-subtle od-row"
                data-testid={`workspace-project-${p.id}`}
                style={{ justifyContent: "space-between", gap: 8, padding: "8px 10px" } as CSSProperties}
              >
                <span className="recent-proj-icon">
                  <UiIconSmall name={p.icon} />
                </span>
                <input
                  type="text"
                  className="input"
                  data-testid={`workspace-rename-${p.id}`}
                  data-ws-rename-project={p.id}
                  value={p.name}
                  style={{ padding: "5px 8px", fontSize: 13, fontWeight: 600, flex: 1 } as CSSProperties}
                  aria-label="Project name"
                  onChange={(event) => dispatch({ type: "project/rename", projectId: p.id, name: event.target.value })}
                />
                <button
                  type="button"
                  className={`pill-btn ${p.id === data.activeProjectId ? "pill-dark" : "pill-light"} pill-sm`}
                  data-testid={`workspace-open-${p.id}`}
                  data-ws-open-project={p.id}
                onClick={() => {
                  onClose();
                  // 参考 switchProject(id, 'project')：切项目并进入 Project 页。
                  dispatch({ type: "project/switch", projectId: p.id, nav: "project" });
                  navigateTo("project");
                }}
                >
                  {p.id === data.activeProjectId ? "Active" : "Open"}
                </button>
                {wsProjects.length > 1 ? (
                  <button
                    type="button"
                    className="pill-btn pill-danger pill-sm"
                    data-testid={`workspace-delete-${p.id}`}
                    data-ws-delete-project={p.id}
                    aria-label="Delete project"
                    onClick={() => dispatch({ type: "project/delete", projectId: p.id })}
                  >
                    <UiIconTrash />
                  </button>
                ) : null}
              </div>
            ))}
          </div>
        </div>

        <div className="card-subtle od-stack" style={{ "--od-gap": "8px" } as CSSProperties}>
          <div className="field-label">Create New Project in {activeWorkspace?.name ?? "workspace"}</div>
          <div className="od-row">
            <input
              className="input"
              id="newProjectNameInput"
              data-testid="newProjectNameInput"
              type="text"
              placeholder="e.g. Autumn Film Essay"
              value={newProjectName}
              onChange={(event) => setNewProjectName(event.target.value)}
            />
            <button type="button" className="pill-btn pill-dark pill-sm" id="createProjectBtn" data-testid="createProjectBtn" onClick={handleCreateProject}>
              Create
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

/// 原型 getProjectIcon(p) 的最小映射：图标名直接用项目 icon 字段，未知回落 edit。
function UiIconSmall({ name }: { name: string }) {
  const known: readonly UiIconName[] = ["film", "music", "image", "edit", "mic"];
  const id = known.includes(name as UiIconName) ? (name as UiIconName) : "edit";
  return <UiIcon name={id} size={14} />;
}

function UiIconTrash() {
  return <UiIcon name="trash" size={12} />;
}
