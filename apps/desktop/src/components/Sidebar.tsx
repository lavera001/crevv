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

import { useEffect, useState } from "react";
import { NAV_BOTTOM, NAV_GROUPS, type PageId } from "../nav";
import { readAuthState } from "./AuthGate";
import { onAuthChanged } from "./authBus";
import { AccountFlyout } from "./AccountFlyout";
import { BrandLockup, BrandMascot } from "./BrandLockup";
import { useOpenDialog } from "./dialogs/DialogHost";
import { useWorkbenchData, useWorkbenchDispatch, useWorkbenchUi } from "./state/WorkbenchProvider";
import { registerNavigator } from "./navigate";
import { NavIcon, UiIcon } from "./icons";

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
  const navigate = (id: PageId) => {
    dispatch({ type: "ui/setMobileNav", open: false });
    onNavigate(id);
  };
  registerNavigator(navigate);
  const [recentExpanded, setRecentExpanded] = useState(true);
  // 账户浮层经 authBus 改写 localStorage 后（Switch account / Save Profile），
  // 重读用户显示（原型 renderSidebar 的等价物）。
  const [, bumpAuth] = useState(0);
  useEffect(() => onAuthChanged(() => bumpAuth((v) => v + 1)), []);

  const user = readAuthState().user;
  const workspace = data.workspaces.find((ws) => ws.id === data.activeWorkspaceId) ?? data.workspaces[0];
  const unread = data.notifications.filter((n) => n.unread).length;
  const scheduled = data.calendar.events.filter((ev) => ev.status === "scheduled").length;
  const wsProjects = data.projects.filter((p) => p.workspaceId === data.activeWorkspaceId);
  const visibleProjects = wsProjects.length ? wsProjects : data.projects;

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
        <div className="sidebar-top">
        <div className="brand-bar">
          <div className="brand-left">
            <button type="button" className="brand-lockup-btn" aria-label="crevv — Home" onClick={() => navigate("home")}>
              <BrandLockup />
              <BrandMascot />
            </button>
          </div>
          <button
            type="button"
            className="sidebar-collapse-btn"
            aria-label="Collapse or expand sidebar"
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
              className="recent-toggle"
              data-testid="nav-projects"
              aria-expanded={recentExpanded}
              onClick={() => {
                setRecentExpanded((v) => !v);
                open("workspaceDialog");
              }}
            >
              <span className="recent-chevron">
                <UiIcon name="chevronDown" size={13} />
              </span>
              <span>{NAV_BOTTOM.projects}</span>
            </button>
            <button type="button" className="recent-add-btn" aria-label="New Project" onClick={() => open("workspaceDialog")}>
              <UiIcon name="plus" size={14} />
            </button>
          </div>
          <div className="recent-list" hidden={!recentExpanded}>
            {visibleProjects.map((project, index) => {
              const isActive = project.id === data.activeProjectId;
              return (
                <button
                  key={project.id}
                  type="button"
                  className={`recent-item${isActive ? " active" : ""}`}
                  data-testid={index === 0 ? "nav-project" : `recent-project-${project.id}`}
                  title={project.name}
                  onClick={() => navigate("project")}
                >
                  <span className="recent-item-left">
                    <span className="recent-proj-icon" aria-hidden="true">
                      <UiIcon name={project.icon === "film" ? "film" : project.icon === "music" ? "music" : "image"} size={13} />
                    </span>
                    <span className="recent-item-name od-truncate">{project.name}</span>
                  </span>
                  <span className="recent-proj-time">{project.updated}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Bottom-Left: Space + Invite, Account Footer */}
      <div className="sidebar-bottom-stack">
        <div className="sidebar-space-invite-row">
          <button type="button" className="sidebar-space-btn" data-testid="sidebarSpaceBtn" title="Switch Space & Projects" onClick={() => open("workspaceDialog")}>
            <span className="ws-avatar">{workspace.initial}</span>
            <span className="sidebar-space-meta">
              <span className="od-truncate sidebar-space-name">{workspace.name}</span>
              <span className="od-truncate sidebar-space-sub">
                {workspace.kind} · {workspace.members.length} member{workspace.members.length > 1 ? "s" : ""}
              </span>
            </span>
            <span className="sidebar-space-chev">
              <UiIcon name="chevronDown" size={13} />
            </span>
          </button>
          <button type="button" className="sidebar-invite-btn" data-testid="sidebarInviteBtn" aria-label="Invite collaborators" title="Invite Collaborators" onClick={() => open("inviteDialog")}>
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
          <button type="button" className="bell-btn" data-testid="notifyBtn" aria-label="View notifications" title="Notifications" onClick={() => open("notifyDialog")}>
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
