/**
 * Sidebar.tsx — 左侧栏（原型 <aside class="sidebar"> 的原样移植）
 *
 * 负责：品牌 lockup / ⌘K 搜索 / 三组导航 / "Projects in space" 列表 / 底部
 * workspace + 邀请 + 账户 + 铃铛，以及折叠态（`.sidebar-collapsed`）。
 * 不负责：样式（shell.css.ts）、dialog 内容（DialogHost）、路由（pageRegistry）。
 * 存在理由：外壳是 12 页共用，DOM 结构与类名必须与原型一致，皮肤（暗色修正、
 * 折叠态）才能靠级联生效；测试契约 testid 全部保留：
 *   nav-group-<id> / nav-<id> / nav-projects / nav-workspace / mascot /
 *   openCmdkBtn / personalAccountBtn / notifyBtn（CV-48：flyoutProfileBtn 更名
 *   为 personalAccountBtn——与原型 id 1:1，flyoutProfileBtn 归还浮层内
 *   "Profile & Plan Details" 行）。
 * 契约与原型的两处对齐（原型侧栏没有对应可见控件）：
 *   - nav-project：原型 Project 页从 "Projects in space" 列表进入，这里把列表第一项
 *     作为该 testid；
 *   - nav-settings / nav-workspace：原型里 Settings 在账户 flyout 内、"工作空间与账号"
 *     是中文 nav 契约，二者做 sr-only 钩子，视觉上不出现。
 */

import { useEffect, useRef, useState } from "react";
import { findNavItem, NAV_BOTTOM, NAV_GROUPS, type PageId } from "../nav";
import { readAuthState } from "./AuthGate";
import { onAuthChanged } from "./authBus";
import { AccountFlyout } from "./AccountFlyout";
import { BrandLockup, BrandMascot } from "./BrandLockup";
import { useOpenDialog } from "./dialogs/DialogHost";
import {
  useWorkbenchData,
  useWorkbenchDispatch,
  useWorkbenchStore,
  useWorkbenchUi,
} from "./state/WorkbenchProvider";
import { registerNavigator } from "./navigate";
import { NavIcon, UiIcon } from "./icons";
import {
  DesktopTitlebarDragStrip,
  desktopDragRegion,
  isMacTauriDesktop,
} from "./desktopTitlebar";

type Props = {
  active: PageId;
  onNavigate: (id: PageId) => void;
};

/// 原型 typeLabel()：Studio 模式在侧栏 pill 里的展示名。
const TYPE_LABELS: Record<string, string> = {
  write: "Draft",
  picture: "Image",
  video: "Video",
  audio: "Audio",
  music: "Music",
};

/// 原型把 "Project" 从侧栏导航里拿掉了，入口是 "Projects in space" 列表。
const HIDDEN_NAV_IDS = new Set(["project", "settings"]);

export function Sidebar({ active, onNavigate }: Props) {
  const open = useOpenDialog();
  const dispatch = useWorkbenchDispatch();
  const data = useWorkbenchData();
  const ui = useWorkbenchUi();
  const flyoutOpen = ui.accountFlyoutOpen;
  const mobileNavOpen = ui.mobileNavOpen;
  const collapsed = data.sidebarCollapsed;
  const recentExpanded = data.recentExpanded;
  const store = useWorkbenchStore();
  // S04：用户是否已主动导航。水合恢复绝不覆盖用户水合前的主动导航。
  const userNavigatedRef = useRef(false);
  const userNavRef = useRef<PageId | null>(null);
  const navigate = (id: PageId) => {
    userNavigatedRef.current = true;
    userNavRef.current = id;
    dispatch({ type: "ui/setMobileNav", open: false });
    // 单一真相源：导航即时写回 store.data.activeNav（App.tsx 冻结不改）。
    dispatch({ type: "nav/set", nav: id });
    onNavigate(id);
  };
  registerNavigator(navigate);
  // S04：水合完成（hydrated false→true）时一次性恢复 activeNav 对应的 App 视图。
  // 只调用 onNavigate 更新冻结的 App 路由；store.activeNav 已由 persist/hydrate 带入，
  // 不在此再次 dispatch nav/set。非法值经 findNavItem 白名单校验回落 home，不抛错。
  const hydratedRef = useRef(false);
  useEffect(() => {
    if (!store.hydrated || hydratedRef.current) return;
    hydratedRef.current = true;
    if (userNavigatedRef.current) {
      // 用户已在水合前主动导航：把导航写回 hydrate 后的 store，保持 App 视图与 store 一致。
      if (userNavRef.current) dispatch({ type: "nav/set", nav: userNavRef.current });
      return;
    }
    const restored = findNavItem(data.activeNav) ? (data.activeNav as PageId) : "home";
    onNavigate(restored);
  }, [store.hydrated, data.activeNav, onNavigate]);
  // 账户浮层经 authBus 改写 localStorage 后（Switch account / Save Profile），
  // 重读用户显示（原型 renderSidebar 的等价物）。
  const [, bumpAuth] = useState(0);
  useEffect(() => onAuthChanged(() => bumpAuth((v) => v + 1)), []);

  const user = readAuthState().user;
  const workspace = data.workspaces.find((ws) => ws.id === data.activeWorkspaceId) ?? data.workspaces[0];
  const unread = data.notifications.filter((n) => n.unread).length;
  const scheduled = data.calendar.events.filter((ev) => ev.status === "scheduled").length;
  const visibleProjects = data.projects.filter(
    (p) => p.workspaceId === data.activeWorkspaceId && (!p.personaId || p.personaId === data.activePersonaId),
  );
  const macDesktop = isMacTauriDesktop();
  const dragRegion = desktopDragRegion();

  return (
    <>
      <div
        className="sidebar-backdrop"
        data-testid="sidebarBackdrop"
        hidden={!mobileNavOpen}
        aria-hidden="true"
        onClick={() => dispatch({ type: "ui/setMobileNav", open: false })}
      />
      <aside
        className={`sidebar${collapsed ? " sidebar-collapsed" : ""}${mobileNavOpen ? " open" : ""}`}
        data-testid="sidebar"
        aria-label="Main navigation"
      >
        {macDesktop ? <DesktopTitlebarDragStrip variant="sidebar" /> : null}
        <div className="sidebar-top">
        <div className="brand-bar" data-tauri-drag-region={dragRegion}>
          <div className="brand-left">
            <button type="button" className="brand-lockup-btn" aria-label="crevv — Home" onClick={() => navigate("home")}>
              <BrandLockup />
              <BrandMascot />
            </button>
          </div>
          <button
            type="button"
            id="sidebarCollapseBtn"
            data-testid="sidebarCollapseBtn"
            className="sidebar-collapse-btn"
            aria-label="Collapse or expand sidebar"
            aria-expanded={!collapsed}
            title={collapsed ? "Expand sidebar ([)" : "Collapse sidebar ([)"}
            onClick={() => dispatch({ type: "sidebar/toggleCollapsed" })}
          >
            <UiIcon name="sidebarCollapse" size={17} />
          </button>
        </div>

        <button
          type="button"
          className="cmdk-trigger"
          data-testid="openCmdkBtn"
          aria-label="Open command palette"
          onClick={() => open("cmdkDialog")}
        >
          <span className="od-row cmdk-left">
            <UiIcon name="search" size={15} />
            <span className="cmdk-label">Quick jump...</span>
          </span>
          <span className="kbd-chip">⌘K</span>
        </button>

        <div className="nav-divider" aria-hidden="true"></div>

        <nav aria-label="Pages">
          {NAV_GROUPS.map((group, groupIndex) => (
            <div key={group.id} data-testid={`nav-group-${group.id}`}>
              {groupIndex > 0 ? <div className="nav-divider" aria-hidden="true"></div> : null}
              <div className="nav-group-label">{group.label}</div>
              <div className="nav-section">
                {group.items
                  .filter((item) => !HIDDEN_NAV_IDS.has(item.id))
                  .map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className={`nav-item${item.id === active ? " active" : ""}`}
                      data-testid={`nav-${item.id}`}
                      data-nav={item.id}
                      onClick={() => navigate(item.id)}
                    >
                      <span className="nav-item-left">
                        <NavIcon id={item.id} />
                        <span className="nav-text">{item.label}</span>
                      </span>
                      {item.id === "studio" ? (
                        <span className="nav-pill-count">{TYPE_LABELS[data.studio.mode] ?? data.studio.mode}</span>
                      ) : null}
                      {item.id === "calendar" ? <span className="nav-pill-count">{scheduled}</span> : null}
                    </button>
                  ))}
              </div>
            </div>
          ))}
        </nav>

        <div className="recent-group">
          <div className="recent-collapsed-label" aria-hidden="true">PRJ</div>
          <div className="recent-header-row">
            <button
              type="button"
              id="recentToggleBtn"
              className="recent-toggle"
              data-testid="nav-projects"
              aria-expanded={recentExpanded}
              onClick={() => dispatch({ type: "sidebar/toggleRecent" })}
            >
              <span className="recent-chevron">
                <UiIcon name="chevronDown" size={13} />
              </span>
              <span>{NAV_BOTTOM.projects}</span>
            </button>
            <button
              type="button"
              id="sidebarNewProjectBtn"
              data-testid="sidebarNewProjectBtn"
              className="recent-add-btn"
              aria-label="New Project"
              onClick={() => dispatch({ type: "ui/openDialog", id: "workspaceDialog", payload: { focusField: "newProjectNameInput" } })}
            >
              <UiIcon name="plus" size={14} />
            </button>
          </div>
          <div className="recent-list" hidden={!recentExpanded}>
            {visibleProjects.length === 0 ? (
              <div className="recent-empty-note" data-testid="sidebar-projects-empty">
                {data.personas.length ? "No projects for this persona yet." : "No projects yet."}
              </div>
            ) : null}
            {visibleProjects.map((project, index) => {
              const isActive = project.id === data.activeProjectId;
              return (
                <div key={project.id} className={`recent-item-row${isActive ? " active" : ""}`}>
                  <button
                    type="button"
                    className={`recent-item${isActive ? " active" : ""}`}
                    data-testid={index === 0 ? "nav-project" : `recent-project-${project.id}`}
                    data-select-project={project.id}
                    title={project.name}
                    onClick={() => {
                      dispatch({ type: "project/switch", projectId: project.id, nav: "project" });
                      // 同步冻结的 App 路由（project/switch 只改 store，不驱动 App 视图）。
                      navigate("project");
                    }}
                  >
                    <span className="recent-item-left">
                      <span className="recent-proj-icon" aria-hidden="true">
                        <UiIcon name={project.icon === "film" ? "film" : project.icon === "music" ? "music" : "image"} size={13} />
                      </span>
                      <span className="recent-item-name od-truncate">{project.name}</span>
                    </span>
                    <span className="recent-proj-time">{project.updated}</span>
                  </button>
                  <button
                    type="button"
                    className="recent-delete-btn"
                    data-testid={`sidebar-delete-project-${project.id}`}
                    aria-label={`Delete project ${project.name}`}
                    title={`Delete ${project.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      dispatch({ type: "project/delete", projectId: project.id });
                      dispatch({ type: "ui/toast", text: `Deleted project "${project.name}"` });
                    }}
                  >
                    <UiIcon name="trash" size={12} />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Bottom-Left: Persona, Space + Invite, Account Footer */}
      <div className="sidebar-bottom-stack">
        {(() => {
          const activePersona = data.personas.find((p) => p.id === data.activePersonaId) ?? data.personas[0] ?? null;
          if (!activePersona) return null;
          return (
            <button
              type="button"
              className="sidebar-space-btn sidebar-persona-pill"
              data-testid="sidebarPersonaBadge"
              title={`Active persona: ${activePersona.name} — click to open Persona`}
              style={{ padding: "5px 8px", minHeight: "30px" }}
              onClick={() => navigate("persona")}
            >
              <span className="persona-chip-dot" style={{ width: "20px", height: "20px", fontSize: "10px", flexShrink: 0 }}>
                {activePersona.initial ?? activePersona.name.slice(0, 1)}
              </span>
              <span className="sidebar-space-meta">
                <span className="od-truncate" style={{ fontSize: "11.5px", fontWeight: 600 }}>{activePersona.name}</span>
              </span>
              <span className="badge-pill badge-neutral sidebar-persona-badge" style={{ fontSize: "9.5px", padding: "1px 5px" }}>Persona</span>
            </button>
          );
        })()}
        <div className="sidebar-space-invite-row">
          <button type="button" id="sidebarSpaceBtn" className="sidebar-space-btn" data-testid="sidebarSpaceBtn" title="Switch Persona & Projects" onClick={() => open("workspaceDialog")}>
            <span className="ws-avatar">{workspace?.initial ?? "+"}</span>
            <span className="sidebar-space-meta">
              <span className="od-truncate sidebar-space-name">{workspace?.name ?? "Log in Persona below"}</span>
              <span className="od-truncate sidebar-space-sub">
                {workspace
                  ? `${workspace.kind} · ${workspace.members.length} member${workspace.members.length > 1 ? "s" : ""}`
                  : "Create a workspace"}
              </span>
            </span>
            <span className="sidebar-space-chev">
              <UiIcon name="chevronDown" size={13} />
            </span>
          </button>
          <button type="button" id="sidebarInviteBtn" className="sidebar-invite-btn" data-testid="sidebarInviteBtn" aria-label="Invite collaborators" title="Invite Collaborators" onClick={() => open("inviteDialog")}>
            <UiIcon name="userPlus" size={15} />
          </button>
        </div>

        <div className="user-footer-row">
          <button
            type="button"
            className="user-login-btn"
            data-testid="personalAccountBtn"
            title="Account & Quick Preferences"
            aria-expanded={flyoutOpen ? "true" : "false"}
            onClick={() => dispatch({ type: "ui/setAccountFlyout", open: !flyoutOpen })}
          >
            <span className="user-avatar-badge">{user.initial}</span>
            <span className="user-meta">
              <span className="user-name">{user.name}</span>
              <span className="user-status-line">
                <span className="dot-status dot-green"></span>
                <span>Local workspace</span>
              </span>
            </span>
            <span className="user-chevron">
              <UiIcon name="chevronUp" size={14} />
            </span>
          </button>
          <button type="button" id="notifyBtn" className="bell-btn" data-testid="notifyBtn" aria-label="View notifications" title="Notifications" onClick={() => open("notifyDialog")}>
            <UiIcon name="bell" size={16} />
            {unread > 0 ? <span className="bell-dot"></span> : null}
          </button>
        </div>

        {/* Contract-only hooks the prototype has no visible control for. */}
        <button type="button" className="sr-only" data-testid="nav-settings" onClick={() => navigate("settings")}>
          Settings
        </button>
        <button type="button" className="sr-only" data-testid="nav-workspace" onClick={() => open("inviteDialog")}>
          {NAV_BOTTOM.workspace}
        </button>

        {/* 账户浮层（参考 #accountFlyout：sidebar-bottom-stack 内、fixed 定位弹出）。 */}
        <AccountFlyout />
      </div>
      </aside>
    </>
  );
}
