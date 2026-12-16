/**
 * home.tsx — Home 页（原型 renderHome() 默认态的原样移植）
 *
 * 负责：线程 chip 条、hero（persona 切换 / 标题 / 四站点路径）、会话流、
 * composer（意图 seg-tabs / 输入框 / 工具条与三个弹出层）与三态。
 * 不负责：样式（home.css.ts）；真实的发送 / 线程写回 / bridge；核心状态条
 * （components/pages.tsx 的旧 HomePage 保留给 AC 测试）。
 * 存在理由：Home 是默认落地页，DOM 结构与类名照搬原型，皮肤的级联才能一致。
 * fix1（B1-F1/F2/F6）：composer 附件行、占位文案按原型渲染结果、Studio 快捷 chip 文案、
 * Destinations 脚注按原型目的地总表计算。
 * 测试契约保留：home-hero / home-path / home-step-<id> / chat-stream /
 * composer-card / home-skeleton / 空态文案 / homePickLibraryBtn / homePathWorkflowBtn。
 * 数据全部来自 bridge-contract.draft.ts 的 mock。
 */

import { useState } from "react";
import { HOME_STEPS } from "../../nav";
import { MOCK_DESTINATIONS, MOCK_WORKBENCH, type ChatThread, type HomeEngine } from "../../bridge-contract.draft";
import { PageStates } from "../ui/PageStates";
import { DialogTrigger } from "../dialogs/Trigger";
import { PLATFORM_NAME, PlatformMark, UiIcon } from "../icons";
import { navigateTo } from "../navigate";
import { ActionButton, Block, PageFrame, stateFlags, type ViewState } from "./shared";

const ERROR = "会话加载失败：请确认 crevv-core 正在运行";

/// 原型 typeLabel()：Studio 模式的展示名。
function typeLabel(kind: string): string {
  const labels: Record<string, string> = { write: "Draft", picture: "Image", video: "Video", audio: "Audio", music: "Music" };
  return labels[kind] ?? kind;
}

function SkeletonHome() {
  return (
    <div data-testid="home-skeleton" className="home-stage">
      <div className="home-thread-bar">
        <div className="thread-chips">
          <Block w={90} h={24} id="skeleton-thread-1" />
          <Block w={90} h={24} id="skeleton-thread-2" />
          <Block w={90} h={24} id="skeleton-thread-3" />
        </div>
      </div>
      <Block w="55%" h={32} id="skeleton-hero" />
      <div className="home-path">
        {HOME_STEPS.map((step) => <Block key={step.id} w="100%" h={64} />)}
      </div>
      <Block w="80%" h={48} />
      <Block w="100%" h={56} id="skeleton-composer" />
    </div>
  );
}

type Popover = "plus" | "atref" | "engine" | null;

export function HomeView({ state = "populated" }: { state?: ViewState }) {
  const wb = MOCK_WORKBENCH;
  const per = wb.personas.find((p) => p.id === wb.activePersonaId) ?? wb.personas[0];
  const [activePersonaId, setActivePersonaId] = useState(per.id);
  const [activeThreadId, setActiveThreadId] = useState(wb.projects[0]?.threadId ?? "");
  const engines = wb.homeEngines ?? [];
  const eng: HomeEngine = engines.find((e) => e.id === wb.homeEngineId) ?? engines[0];
  const [popover, setPopover] = useState<Popover>(null);
  const [intent, setIntent] = useState<"quick" | "project">("quick");

  const wsThreads = (wb.chatThreads ?? []).filter((t) => !t.workspaceId || t.workspaceId === wb.activeWorkspaceId);
  const visibleThreads = wsThreads.length ? wsThreads : wb.chatThreads ?? [];
  const thread: ChatThread | undefined = visibleThreads.find((t) => t.id === activeThreadId) ?? visibleThreads[0];
  const studio = wb.studio;
  const personaAccounts = per.accounts ?? {};
  const connectedPlats = Object.keys(personaAccounts).filter((id) => personaAccounts[id]?.connected);
  const homeTargets = studio.selectedPlatforms.filter((id) => personaAccounts[id]?.connected);
  // 原型 homeSoonCount：目的地总表里「未连接且没有适配器」的数量（不是 persona 账号表的补集）。
  const readyAdapterIds = new Set(wb.settings.platformClis.filter((c) => c.status === "Ready").map((c) => c.destination));
  const homeSoonCount = MOCK_DESTINATIONS.filter((d) => !personaAccounts[d.id]?.connected && !d.adapter && !d.byo && !readyAdapterIds.has(d.id)).length;
  const homeAdapters = wb.settings.platformClis.filter((c) => c.status === "Ready").length;
  const connectedClis = (wb.settings.installedClis ?? []).filter((c) => c.status);
  const homeLayerCount = Object.values(studio.bundleLayers).filter(Boolean).length;
  const gated = wb.workflows.filter((w) => w.steps.some((s) => s.kind === "approval" && s.enabled)).length;
  const mcpServers = wb.settings.mcpServers;
  const activePlugins = wb.plugins.filter((p) => p.enabled);

  const populated = (
    <div className="home-stage">
      <div className="home-thread-bar">
        <div className="thread-chips">
          {visibleThreads.map((th) => {
            const linkedPrj = wb.projects.find((p) => p.threadId === th.id);
            return (
              <button
                type="button"
                key={th.id}
                className={`thread-chip${thread?.id === th.id ? " active" : ""}`}
                data-testid={thread?.id === th.id ? "home-thread-active" : `home-thread-${th.id}`}
                onClick={() => setActiveThreadId(th.id)}
              >
                <span>{th.title}</span>
                {linkedPrj ? <span className="badge-pill badge-sky thread-chip-badge">Project</span> : null}
              </button>
            );
          })}
          <button type="button" className="pill-btn pill-light pill-sm">
            <UiIcon name="plus" size={12} /> New Thread
          </button>
        </div>
        <div className="od-cluster home-thread-actions">
          <button type="button" className="pill-btn pill-light pill-sm">
            <UiIcon name="edit" size={12} /> Rename
          </button>
          {visibleThreads.length > 1 ? (
            <button type="button" className="pill-btn pill-outline pill-sm">
              <UiIcon name="trash" size={12} /> Delete
            </button>
          ) : null}
        </div>
      </div>

      <div className="home-hero" data-testid="home-hero">
        <div className="od-cluster home-persona-row">
          {wb.personas.map((p) => (
            <button
              type="button"
              key={p.id}
              className={`pill-btn pill-sm home-persona-pill ${p.id === activePersonaId ? "pill-dark" : "pill-light"}`}
              onClick={() => setActivePersonaId(p.id)}
            >
              <span className="persona-chip-dot">{p.initial ?? p.name.slice(0, 1)}</span>
              <span>{p.name}</span>
            </button>
          ))}
        </div>
        <h2 className="home-hero-title">Your Publishing Workbench</h2>
        <p className="home-hero-sub">Connect your own CLIs and your own API keys. Keys stay on this device. Create, send to your channels, then turn the steps into a workflow you own.</p>
        <div className="home-path" data-testid="home-path">
          <button type="button" className="home-path-node" data-testid="home-step-tools" data-home-step="connect">
            <span className="home-path-head">
              <span className="home-path-num">1</span>
              <span className="home-path-label">{HOME_STEPS[0].label}</span>
            </span>
            <strong className="home-path-value od-truncate">{eng?.name ?? "No engine"}</strong>
            <span className="home-path-sub">
              {connectedClis.length} CLI{connectedClis.length === 1 ? "" : "s"} · {homeAdapters} account{homeAdapters === 1 ? "" : "s"}
            </span>
          </button>
          <span className="home-path-link" aria-hidden="true"></span>
          <button type="button" className="home-path-node" data-testid="home-step-draft" data-home-step="create">
            <span className="home-path-head">
              <span className="home-path-num">2</span>
              <span className="home-path-label">{typeLabel("write")}</span>
            </span>
            <strong className="home-path-value od-truncate" title={studio.title || "Untitled draft"}>{studio.title || "Untitled draft"}</strong>
            <span className="home-path-sub">
              {typeLabel(studio.mode)} · {homeLayerCount} layer{homeLayerCount === 1 ? "" : "s"}
            </span>
          </button>
          <span className="home-path-link" aria-hidden="true"></span>
          <button type="button" className="home-path-node" data-testid="home-step-destinations" data-home-step="distribute">
            <span className="home-path-head">
              <span className="home-path-num">3</span>
              <span className="home-path-label">Destinations</span>
            </span>
            <span className="home-path-chips">
              {homeTargets.length ? homeTargets.slice(0, 6).map((id) => <PlatformMark key={id} id={id} size={14} />) : <UiIcon name="plus" size={14} />}
            </span>
            <span className="home-path-sub">
              {homeTargets.length} chosen · {connectedPlats.length} connected
              <br />
              <span className="home-path-subtle">{homeSoonCount} more coming soon</span>
            </span>
          </button>
          <span className="home-path-link" aria-hidden="true"></span>
          <div className="home-path-node home-path-final" data-testid="home-step-finalise">
            <span className="home-path-head">
              <span className="home-path-num">4</span>
              <span className="home-path-label">Finalise</span>
              <span className="badge-pill badge-active home-final-badge">Manual approval</span>
            </span>
            <button type="button" className="pill-btn pill-dark pill-sm home-publish-btn" disabled={!homeTargets.length}>
              <UiIcon name="bolt" size={12} /> Confirm &amp; Publish
            </button>
            <span className="home-path-foot">
              <DialogTrigger id="promoteWorkflowDialog" testid="homePathWorkflowBtn" className="home-path-linkbtn">
                <UiIcon name="workflow" size={11} /> Save as Workflow
              </DialogTrigger>
              <span className="home-path-sub home-path-foot-sub">
                {gated === wb.workflows.length ? `${wb.workflows.length} workflow${wb.workflows.length === 1 ? "" : "s"}` : `${wb.workflows.length - gated} of ${wb.workflows.length} without a gate`}
              </span>
            </span>
          </div>
        </div>
        <div className="od-cluster home-studio-quick">
          <span className="home-studio-quick-label">Or start in Studio:</span>
          {(["write", "picture", "video", "music"] as const).map((mode) => (
            <button type="button" key={mode} className="pill-btn pill-light pill-sm home-quick-pill" onClick={() => navigateTo("studio")}>
              <UiIcon name={mode === "write" ? "edit" : mode === "picture" ? "image" : mode === "video" ? "film" : "music"} size={12} />
              {/* 原型这里手写 Draft / Images / Video / Audio，不走 typeLabel()。 */}
              {mode === "write" ? "Draft" : mode === "picture" ? "Images" : mode === "video" ? "Video" : "Audio"}
            </button>
          ))}
        </div>
      </div>

      <div className="chat-stream" data-testid="chat-stream">
        {(thread?.messages ?? []).map((msg, index) => (
          <div key={msg.id} className={`chat-msg ${msg.role}`}>
            <div className="chat-bubble od-stack" data-testid={`chat-bubble-${index + 1}`}>
              <div>{msg.text}</div>
            </div>
          </div>
        ))}
      </div>

      <div className="composer-card" data-testid="composer-card">
        <div className="home-intent-bar">
          <div className="seg-tabs home-intent-tabs">
            <button type="button" className={`seg-tab${intent === "quick" ? " active" : ""}`} onClick={() => setIntent("quick")}>
              <UiIcon name="bolt" size={13} /> Quick Post
            </button>
            <button type="button" className={`seg-tab${intent === "project" ? " active" : ""}`} onClick={() => setIntent("project")}>
              <UiIcon name="workflow" size={13} /> Start New Project
            </button>
          </div>
          <span className="home-intent-hint">
            {intent === "project"
              ? "Creates a new project in Projects in space (Canvas + Studio) and opens it"
              : "Drafts a short post with #hashtags — review it, then Confirm & Publish"}
          </span>
        </div>

        {/* 原型的附件行：有已关联工具 / 附件时才渲染（默认态带一条 MCP）。 */}
        {(wb.homeLinkedTools ?? []).length ? (
          <div className="od-cluster home-attach-row" data-testid="home-attach-row">
            {(wb.homeLinkedTools ?? []).map((tl) => (
              <span key={`${tl.kind}:${tl.id}`} className="attach-chip home-linked-tool">
                <UiIcon name="plug" size={12} /> {tl.name}
                <button type="button" aria-label="Unlink tool">×</button>
              </span>
            ))}
          </div>
        ) : null}

        <textarea
          className="composer-textarea"
          data-testid="composer-input"
          rows={2}
          /* 原型用 innerHTML 拼属性，占位文案里的半角引号把 placeholder 属性截断在 "(e.g. "；基线截图即为此截断文案，原样照搬。 */
          placeholder={intent === "project" ? "Describe a campaign, article series, novel chapter, or video to start a new project..." : "Draft a quick post idea (e.g. "}
        ></textarea>

        <div className="composer-toolbar">
          <div className="od-cluster composer-tools">
            <span className="pop-anchor">
              <button type="button" className="pill-btn pill-light pill-sm" data-testid="homePlusMenuBtn" aria-expanded={popover === "plus"} onClick={() => setPopover(popover === "plus" ? null : "plus")}>
                <UiIcon name="plus" size={14} /> Attach / Connect
              </button>
              {popover === "plus" ? (
                <div className="composer-popover">
                  <div className="field-label popover-label">Files &amp; Assets</div>
                  <button type="button" className="popover-option">
                    <span><UiIcon name="upload" size={14} /> Upload from computer...</span>
                    <span className="kbd-chip">Local</span>
                  </button>
                  <DialogTrigger id="pickerDialog" testid="homePickLibraryBtn" className="popover-option">
                    <span><UiIcon name="folder" size={14} /> Attach from Library...</span>
                    <span className="kbd-chip">{wb.library.length}</span>
                  </DialogTrigger>
                  <div className="field-label popover-label popover-label-gap">MCP Servers &amp; Plugins</div>
                  {mcpServers.map((m) => (
                    <button type="button" key={m.id} className="popover-option">
                      <span>{m.name}</span>
                      <span className="badge-pill badge-neutral">Link</span>
                    </button>
                  ))}
                  {activePlugins.slice(0, 4).map((p) => (
                    <button type="button" key={p.id} className="popover-option">
                      <span>{p.name}</span>
                      <span className="badge-pill badge-neutral">Link</span>
                    </button>
                  ))}
                  <div className="field-label popover-label popover-label-gap">Connected Channels ({per.name})</div>
                  {connectedPlats.map((cid) => (
                    <button type="button" key={cid} className="popover-option">
                      <span>{PLATFORM_NAME[cid] ?? cid} ({personaAccounts[cid]?.handle})</span>
                      <span className="badge-pill badge-neutral">Link</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </span>
            <span className="pop-anchor">
              <button type="button" className="pill-btn pill-outline pill-sm" data-testid="homeAtRefBtn" aria-expanded={popover === "atref"} onClick={() => setPopover(popover === "atref" ? null : "atref")}>
                <UiIcon name="at" size={13} /> Reference
              </button>
              {popover === "atref" ? (
                <div className="composer-popover">
                  <div className="field-label popover-label">Quick @ Reference Library Assets &amp; Skills</div>
                  {wb.library.slice(0, 6).map((it) => (
                    <button type="button" key={it.id} className="popover-option">
                      <span className="od-truncate">@{it.title}</span>
                      <span className="badge-pill badge-neutral">{typeLabel(it.type)}</span>
                    </button>
                  ))}
                  <div className="field-label popover-label popover-label-gap">Active Skills</div>
                  {wb.canvas.skills.filter((s) => s.enabled).map((sk) => (
                    <button type="button" key={sk.id} className="popover-option">
                      <span className="od-truncate">/{sk.name}</span>
                      <span className="badge-pill badge-sky">Skill</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </span>
          </div>
          <div className="od-cluster composer-send">
            <span className="pop-anchor">
              <button type="button" className="pill-btn pill-outline pill-sm" data-testid="homeEnginePickerBtn" aria-expanded={popover === "engine"} onClick={() => setPopover(popover === "engine" ? null : "engine")}>
                <span className={`badge-pill ${eng?.kind === "CLI" ? "badge-sky" : "badge-active"} engine-kind-badge`}>{eng?.kind}</span>
                <span>{eng?.name}</span>
              </button>
              {popover === "engine" ? (
                <div className="composer-popover align-right">
                  <div className="field-label popover-label">Choose CLI Runner or LLM ({engines.length} available)</div>
                  {engines.map((e) => (
                    <button type="button" key={e.id} className={`popover-option${e.id === eng?.id ? " active" : ""} engine-option`} onClick={() => setPopover(null)}>
                      <div className="od-row engine-option-head">
                        <strong>{e.name}</strong>
                        <span className={`badge-pill ${e.kind === "CLI" ? "badge-sky" : "badge-active"}`}>{e.kind} · {e.tag}</span>
                      </div>
                      <span className="engine-option-desc">{e.desc}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </span>
            <button type="button" className="pill-btn pill-dark pill-sm" data-testid="homeSendBtn">
              {intent === "project" ? "Start New Project ›" : "Draft Quick Post"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <PageFrame id="home" title="Home" subtitle="Connect your tools, create, distribute to your own channels, then automate the steps">
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="还没有对话"
        emptyBody="写下第一个想法，或从下方入口启动 Quick Post / 新项目。"
        emptyActions={
          <>
            <ActionButton id="home-empty-start">开始创作</ActionButton>
            <ActionButton id="home-empty-new-thread">新建对话</ActionButton>
          </>
        }
        skeleton={<SkeletonHome />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
