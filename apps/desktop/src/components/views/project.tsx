/**
 * project.tsx — Project 工作台（原型 renderProjectSpace() 的原样移植）
 *
 * 负责：项目头卡（徽标 / 标题 / 简报 / 就绪度里程碑 / Memory 锁）、bundle 四卡、
 * 关联资产与排期两卡、右侧 Copilot 面板与三态。
 * 不负责：样式（project.css.ts + shell.css.ts 的 card/pill/badge 原语）；真实的
 * Copilot 对话与 Studio / Canvas 写回；bridge；路由与三态机制。
 * 存在理由：项目页是跨 Library / Calendar / Canvas 的枢纽，原型 DOM 与类名照搬
 * 才能让级联皮肤一致。测试契约保留：project-space-grid / project-bundle-grid /
 * project-copilot-panel / project-skeleton / 空、错误文案。
 * 数据全部来自 bridge-contract.draft.ts 的 mock。fix1（B1-F3/F6）：Image carousel
 * 卡的按钮移到标题下方；里程碑与各项计数随 mock 对齐原型默认态。
 */

import { type Project, type StudioState } from "../../bridge-contract.draft";
import { readAuthState } from "../AuthGate";
import { ThinkingPanelMeta } from "../ThinkingPanel";
import { createEmptyStudio, createInitialWorkbenchData } from "../state/initial";
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type CSSProperties, type KeyboardEvent } from "react";
import {
  useWorkbenchDataOptional,
  useWorkbenchDispatchOptional,
} from "../state/WorkbenchProvider";
import type { WorkbenchAction } from "../state/actions";
import type { ChatMessageWithExtra, ProjectWithPersona, StudioMediaState } from "../state/types";
import { PageStates } from "../ui/PageStates";
import { SecretUnlockModal } from "../ui/SecretUnlockModal";
import { ArmedButton } from "../dialogs/bits";
import { DialogTrigger } from "../dialogs/Trigger";
import { UiIcon, type UiIconName } from "../icons";
import { navigateTo } from "../navigate";
import {
  createDraftSession,
  type DraftPhase,
  type DraftSessionController,
} from "../../lib/draftSession";
import {
  buildGenerationContext,
  filterMemoryForContext,
  secondBrainProjectPath,
  stripCharCountAnnotations,
  thinkingStatusLabel,
} from "../../lib/generationContext";
import { useProjectGeneration } from "../../lib/activeGeneration";
import { engineDisplayName, engineKindLabel, notifyEnginesChanged, selectActiveEngine, useAvailableEngines } from "../../lib/engines";
import {
  defaultTitleFromText,
  getSyncedDraft,
  overwriteSyncedDraft,
  readSyncedDraft,
  setDraftGenerating,
  useDraftDeletion,
  useSyncedDraft,
} from "../../lib/draftSync";
import { resolveArtifactUrl, type DraftArtifactWire } from "../../lib/draftMedia";
import { suggestHashtagsForContext } from "./studio";
import { Block, PageFrame, stateFlags, type ViewState } from "./shared";

const ERROR = "Failed to load project workbench: retry or restart the core";

/// 原型 typeLabel()：资产类型的展示名。
function typeLabel(kind: string): string {
  const labels: Record<string, string> = { write: "Draft", picture: "Image", video: "Video", audio: "Audio", music: "Music", memory: "Memory Bible" };
  return labels[kind] ?? kind;
}

function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

const TYPE_ICON: Record<string, UiIconName> = { image: "image", film: "film", music: "music", edit: "edit" };

/// m1-ui-visual-b2：导出给 Library 卡的项目徽标用（原型 getProjectIcon）。
export function projectIcon(project: Project): UiIconName {
  return TYPE_ICON[project.icon] ?? "edit";
}

function SkeletonProject() {
  return (
    <div data-testid="project-skeleton" className="project-space-grid">
      <div className="od-stack">
        <Block w="100%" h={120} id="skeleton-project-head" />
        <div className="cards-2col">
          <Block w="100%" h={90} /><Block w="100%" h={90} />
        </div>
        <div className="cards-2col">
          <Block w="100%" h={140} /><Block w="100%" h={140} />
        </div>
      </div>
      <Block w="100%" h={360} id="skeleton-copilot" />
    </div>
  );
}

export function ProjectView({ state = "populated" }: { state?: ViewState }) {
  // CV-50：有 Provider 读写 store；无 Provider（纯视觉单测）降级 MOCK，外观零漂移。
  const store = useWorkbenchDataOptional();
  const dispatch = useWorkbenchDispatchOptional();
  const emptyFallback = createInitialWorkbenchData();
  const wb = (store ?? emptyFallback) as unknown as typeof emptyFallback;
  const act = (a: WorkbenchAction) => dispatch?.(a);
  /// CV-50：导航同时写回共享 activeNav（navigateTo 在无外壳单测中静默忽略）。
  const go = (nav: Parameters<typeof navigateTo>[0]) => { act({ type: "nav/set", nav }); navigateTo(nav); };
  const personaProjects = (wb.projects as ProjectWithPersona[]).filter(
    (p) => !p.personaId || p.personaId === wb.activePersonaId,
  );
  const prj =
    personaProjects.find((p) => p.id === wb.activeProjectId) ??
    personaProjects[0] ??
    null;
  const per = wb.personas.find((p) => p.id === wb.activePersonaId) ?? wb.personas[0];
  const { engines } = useAvailableEngines();
  const eng = selectActiveEngine(engines, wb.homeEngineId);
  // CV-50 P10/P11：Copilot 草稿是临时 UI 态（不入 store、不入撤销栈），发送写回项目独立线程。
  const [copilotDraft, setCopilotDraft] = useState("");
  const [rightPanelHidden, setRightPanelHidden] = useState(() => { try { return localStorage.getItem("crevv.rightPanelHidden")==="1"; } catch { return false; } });
  const toggleRightPanel = () => setRightPanelHidden((v) => { try { localStorage.setItem("crevv.rightPanelHidden", v?"0":"1"); } catch {} return !v; });
  const [copilotPhase, setCopilotPhase] = useState<DraftPhase>("idle");
  const [copilotStream, setCopilotStream] = useState("");
  const [copilotThinking, setCopilotThinking] = useState("");
  const [copilotError, setCopilotError] = useState<string | null>(null);
  const [noEngineNotice, setNoEngineNotice] = useState(false);
  const [unlockEngineId, setUnlockEngineId] = useState<string | null>(null);
  const copilotSessionRef = useRef<DraftSessionController | null>(null);
  const copilotStreamRef = useRef("");
  const copilotThinkingRef = useRef("");
  const pendingPromptRef = useRef("");
  const homeGen = useProjectGeneration(prj?.id);
  const projectStudio = (prj
    ? (wb.studioByProject?.[prj.id] ?? (prj.id === wb.activeProjectId ? wb.studio : undefined))
    : undefined) as StudioMediaState | undefined;
  const boundDraftId = projectStudio?.draftId;
  const syncedDraft = useSyncedDraft(boundDraftId);
  const handleDraftDeleted = useCallback((deletedId: string) => {
    if (dispatch) dispatch({ type: "draft/clearDeleted", draftId: deletedId });
  }, [dispatch]);
  useDraftDeletion(handleDraftDeleted);
  useEffect(() => {
    if (eng) setNoEngineNotice(false);
  }, [eng]);
  if (!prj) {
    return (
      <PageFrame id="project" title="Projects" subtitle="Brief, deliverables, linked assets, Calendar slots & synced Copilot">
        <div className="card od-stack" data-testid="project-empty-state" style={{ alignItems: "flex-start", gap: "12px", padding: "28px" }}>
          <strong style={{ fontSize: "16px" }}>{per ? `No projects for ${per.name} yet` : "No projects yet"}</strong>
          <p className="section-sub" style={{ margin: 0 }}>Start a new project from Home or create one directly in this workspace.</p>
          <div className="od-cluster">
            <button type="button" className="pill-btn pill-dark pill-sm" data-testid="prjEmptyNewBtn" onClick={() => act({ type: "ui/openDialog", id: "workspaceDialog", payload: { focusField: "newProjectNameInput" } })}>
              <UiIcon name="plus" size={13} /> New Project
            </button>
            <button type="button" className="pill-btn pill-light pill-sm" data-testid="prjEmptyHomeBtn" onClick={() => go("home")}>
              Go to Home
            </button>
          </div>
        </div>
      </PageFrame>
    );
  }
  const thread = wb.chatThreads?.find((t) => t.id === prj.threadId) ?? null;
  const board = wb.canvas.boards.find((b) => b.id === prj.boardId) ?? wb.canvas.boards[0];
  const linkedWorkflow = board
    ? (wb.workflows ?? []).find((w) => w.sourceBoardId === board.id)
    : undefined;
  const s: StudioState = projectStudio ?? createEmptyStudio();
  const liveBody = boundDraftId && syncedDraft.record ? syncedDraft.record.text : s.body;
  const liveTitle = projectStudio?.customTitle
    || (boundDraftId && syncedDraft.record ? defaultTitleFromText(syncedDraft.record.text, s.title || prj.name) : s.title);
  const memRules = filterMemoryForContext(wb.settings.memoryEntries, {
    personaId: per?.id,
    personaName: per?.name,
    projectId: prj.id,
  });
  const activePic = s.pictureGallery[0];
  const lockedNodesCount = board?.nodes?.filter((n) => n.locked || n.kind === "memory").length ?? 0;
  const preflightBadge = s.lastChecks
    ? s.lastChecks.complianceOk && s.lastChecks.driftOk
      ? { cls: "badge-active", label: "Checks passed" }
      : { cls: "badge-amber", label: "Needs a check pass" }
    : { cls: "badge-neutral", label: "Not Scanned" };
  const calEvents = wb.calendar?.events ?? [];
  const isScheduledOrPub = calEvents.some((ev) => ev.title.toLowerCase().includes((liveTitle || prj.name).slice(0, 16).toLowerCase()));
  const shots = s.videoShots ?? [];
  const milestones = [
    { label: "Brief", done: prj.brief.trim().length > 10, nav: "project", mode: "" },
    { label: typeLabel("write"), done: countWords(liveBody) >= 20, nav: "studio", mode: "write" },
    { label: "Visuals", done: s.pictureGallery.length > 0, nav: "studio", mode: "picture" },
    { label: "Motion/Audio", done: shots.length > 0 && shots.every((sh) => sh.stable) && Boolean(s.audioTranscript || s.musicPrompt), nav: "studio", mode: "video" },
    // CV-74 任务4 / O-2=A：Checks 里程碑带 mode:"write"，点击同时写 studio.mode + nav（M05）。
    { label: "Checks", done: Boolean(s.lastChecks && s.lastChecks.complianceOk && s.lastChecks.driftOk), nav: "studio", mode: "write" },
    { label: "Scheduled", done: isScheduledOrPub, nav: "calendar", mode: "" },
  ];
  const doneMilestones = milestones.filter((m) => m.done).length;
  const projectAssets = wb.library.filter((x: { projectId?: string }) => x.projectId === prj.id);
  const projectEvents = calEvents.filter((e) => e.projectId === prj.id);
  const copilotInFlight = copilotPhase === "queued" || copilotPhase === "waiting" || copilotPhase === "streaming";
  function startCopilotGeneration(instruction: string, engine: "cli" | "api", engineId: string, sourceMsgId?: string) {
    if (!prj) return;
    pendingPromptRef.current = instruction;
    copilotStreamRef.current = "";
    copilotThinkingRef.current = "";
    setCopilotStream("");
    setCopilotThinking("");
    setCopilotError(null);
    const existingDraftId = boundDraftId;
    const contextBlock = buildGenerationContext({
      persona: per,
      memoryEntries: wb.settings.memoryEnabled === false ? [] : wb.settings.memoryEntries,
      projectId: prj.id,
      projectBrief: prj.brief,
      messages: thread?.messages,
      currentDraft: existingDraftId && liveBody.trim() ? liveBody : undefined,
    });
    const session = createDraftSession({
      engine,
      engineId,
      oneLiner: instruction,
      persona: contextBlock,
      personaId: per?.id,
      projectId: prj.id,
      memoryEnabled: wb.settings.memoryEnabled !== false,
      pollIntervalMs: 120,
      onPhase: (p, snap) => {
        setCopilotPhase(p);
        const lockId = existingDraftId || snap.draftId;
        if (lockId) setDraftGenerating(lockId, p === "queued" || p === "waiting" || p === "streaming");
      },
      onFrame: (frame) => {
        if (frame.kind === "thinking" && typeof frame.text === "string" && frame.text.length) {
          copilotThinkingRef.current += frame.text;
          setCopilotThinking(copilotThinkingRef.current);
        }
        if (frame.kind === "token" && typeof frame.text === "string" && frame.text.length) {
          copilotStreamRef.current += frame.text;
          setCopilotStream(copilotStreamRef.current);
        }
      },
      onSecretLocked: (lockedId) => {
        setUnlockEngineId(lockedId || engineId);
      },
      onTerminal: (snap) => {
        const lockId = existingDraftId || snap.draftId;
        if (lockId) setDraftGenerating(lockId, false);
        if (snap.phase === "succeeded") {
          const nextText = stripCharCountAnnotations(snap.text || copilotStreamRef.current);
          copilotStreamRef.current = "";
          copilotThinkingRef.current = "";
          setCopilotStream("");
          setCopilotThinking("");
          if (sourceMsgId) {
            act({
              type: "chat/updateMessage",
              messageId: sourceMsgId,
              patch: { genStatus: "succeeded", genError: undefined },
            });
          }
          const replyMsgId = `m-ai-${Date.now()}`;
          if (existingDraftId) {
            void overwriteSyncedDraft(existingDraftId, nextText)
              .then((saved) => {
                act({
                  type: "studio/bindDraft",
                  projectId: prj.id,
                  draftId: existingDraftId,
                  title: projectStudio?.customTitle || defaultTitleFromText(saved.text),
                  body: saved.text,
                });
                act({
                  type: "chat/send",
                  message: { id: replyMsgId, role: "ai", text: saved.text, draftId: existingDraftId },
                  intent: "quick",
                  threadId: prj.threadId,
                });
              })
              .catch((err) => {
                setCopilotError(err instanceof Error ? err.message : "Failed to save draft");
              });
          } else if (snap.draftId) {
            const targetId = snap.draftId;
            act({
              type: "studio/bindDraft",
              projectId: prj.id,
              draftId: targetId,
              title: defaultTitleFromText(nextText),
              body: nextText,
            });
            act({
              type: "chat/send",
              message: { id: replyMsgId, role: "ai", text: nextText, draftId: targetId },
              intent: "quick",
              threadId: prj.threadId,
            });
            void readSyncedDraft(targetId).catch(() => {});
          }
        } else if (snap.phase === "cancelled") {
          if (sourceMsgId) {
            act({
              type: "chat/updateMessage",
              messageId: sourceMsgId,
              patch: { genStatus: "cancelled", genError: undefined },
            });
          }
          setCopilotError(`Stopped; kept ${snap.keptChars} characters`);
        } else if (snap.phase === "failed") {
          const message = snap.error ?? "Generation failed. Retry or check engine settings.";
          if (sourceMsgId) {
            act({
              type: "chat/updateMessage",
              messageId: sourceMsgId,
              patch: { genStatus: "failed", genError: message },
            });
          }
          setCopilotError(message);
        }
      },
    });
    copilotSessionRef.current = session;
    void session.start();
  }

  function sendCopilot(text: string) {
    const value = text.trim();
    if (!value || !prj || copilotInFlight) return;
    const msg = { id: `m-${Date.now()}`, role: "user" as const, text: value, ...(boundDraftId ? { draftId: boundDraftId } : {}) };
    act({
      type: "chat/send",
      message: msg,
      intent: "quick",
      threadId: prj.threadId,
      projectThread: thread
        ? undefined
        : {
            id: prj.threadId || `th-${prj.id}`,
            workspaceId: prj.workspaceId,
            title: prj.name,
            updated: "Just now",
            messages: [msg],
          },
    });
    if (value.toLowerCase().includes("tag")) {
      act({ type: "studio/setHashtags", hashtags: suggestHashtagsForContext(liveBody, s.mode) });
    }
    setCopilotDraft("");
    if (!eng || !eng.engine_id) {
      setNoEngineNotice(true);
      return;
    }
    setNoEngineNotice(false);
    startCopilotGeneration(value, eng.kind, eng.engine_id);
  }

  const populated = (
    <div className="project-space-grid" data-testid="project-space-grid" style={rightPanelHidden?{gridTemplateColumns:"minmax(0,1fr)"}:undefined}>
      <div className="od-stack project-left">
        <div className="card od-stack project-head-card">
          <div className="od-row project-head-row">
            <div className="project-head-main">
              <div className="od-cluster project-badges">
                <span className="badge-pill badge-sky"><UiIcon name={projectIcon(prj)} size={12} /> In Progress</span>
                <span className="badge-pill badge-neutral">{per?.name ?? "No persona"}</span>
                <span className="badge-pill badge-active">{board?.nodes?.length ?? 0} Canvas nodes · {lockedNodesCount} locked</span>
                <span className={`badge-pill ${preflightBadge.cls}`}>{preflightBadge.label}</span>
              </div>
              <input
                className="input prj-title-input"
                type="text"
                data-testid="prjTitleInput"
                value={prj.name}
                onChange={(e) => act({ type: "project/rename", projectId: prj.id, name: e.target.value })}
                aria-label="Project title"
              />
            </div>
            <div className="od-cluster project-head-actions">
              <button type="button" className="pill-btn pill-outline pill-sm" data-testid="prjProjectAssetsBtn" onClick={() => { act({ type: "library/setProjectFilter", projectId: prj.id }); go("library"); }}>
                <UiIcon name="folder" size={13} /> Project Assets
              </button>
              <button type="button" className="pill-btn pill-light pill-sm" data-testid="prjOpenCanvasBtn" onClick={() => {
                if (!board) {
                  act({ type: "ui/toast", text: "Could not connect: no canvas board found" });
                  return;
                }
                act({ type: "canvas/setActiveBoard", boardId: board.id });
                act({ type: "ui/toast", text: "Connected to Canvas" });
                go("canvas");
              }}>
                <UiIcon name="canvas" size={13} /> Open Canvas
              </button>
              <button type="button" className="pill-btn pill-dark pill-sm" onClick={() => go("studio")}>
                <UiIcon name="edit" size={13} /> Open Studio
              </button>
              {linkedWorkflow ? (
                <button
                  type="button"
                  className="pill-btn pill-sky pill-sm"
                  data-testid="prjOpenWfBtn"
                  onClick={() => {
                    act({ type: "workflow/setActive", workflowId: linkedWorkflow.id });
                    act({ type: "ui/toast", text: "Connected to Workflow" });
                    go("workflows");
                  }}
                >
                  <UiIcon name="workflow" size={13} /> Open Workflow
                </button>
              ) : null}
              <button
                type="button"
                data-testid="prjPromoteWfBtn"
                className="pill-btn pill-sky pill-sm"
                onClick={() => act({ type: "ui/openDialog", id: "promoteWorkflowDialog", payload: board ? { boardId: board.id } : undefined })}
              >
                <UiIcon name="workflow" size={13} /> Promote
              </button>
              <ArmedButton
                testId="prjDeleteBtn"
                label="Delete"
                armedLabel="Confirm delete?"
                onArmed={() => {
                  const deletedName = prj.name;
                  const hadOthers = personaProjects.length > 1;
                  act({ type: "project/delete", projectId: prj.id });
                  act({ type: "ui/toast", text: `Deleted project "${deletedName}"` });
                  if (!hadOthers) go("home");
                }}
              />
            </div>
          </div>
          <div>
            <label className="field-label" htmlFor="prjBriefInput">Project Brief &amp; Creative Direction</label>
            <textarea
              className="textarea"
              id="prjBriefInput"
              data-testid="prjBriefInput"
              rows={5}
              style={{ minHeight: "112px", resize: "vertical" }}
              value={prj.brief}
              onChange={(e) => act({ type: "project/setBrief", projectId: prj.id, brief: e.target.value })}
            ></textarea>
          </div>
          <div className="od-stack project-readiness">
            <div className="od-row project-readiness-head">
              <span className="prj-readiness-label">Project Readiness ({doneMilestones}/6 milestones)</span>
              <span className="prj-readiness-count">{s.selectedPlatforms.length} target channel(s)</span>
            </div>
            <div className="od-cluster">
              {milestones.map((ms) => (
                <button type="button" key={ms.label} data-testid={`prjMilestone-${ms.label}`} className={`pill-btn pill-sm prj-milestone ${ms.done ? "pill-sky" : "pill-outline"}`} onClick={() => { if (ms.mode) act({ type: "studio/setMode", mode: ms.mode as "write" | "picture" | "video" }); go(ms.nav as "project" | "studio" | "calendar"); }}>
                  {ms.done ? "✓" : "○"} {ms.label}
                </button>
              ))}
            </div>
          </div>
          <div className="od-cluster" data-testid="prjMemoryLocks">
            <span className="badge-pill badge-neutral" data-testid="prjSecondBrainPath" style={{ fontFamily: "var(--font-mono)", fontSize: "10.5px" }}>
              {secondBrainProjectPath(prj.id, per?.id)}
            </span>
            <span className="prj-card-sub" data-testid="prjSecondBrainNote">
              {wb.settings.memoryEnabled === false
                ? "Memory is off in Settings — notes here are not loaded into generation."
                : "Persona + Project memory notes (.md/.txt) in these folders load into generation."}
            </span>
            <span className="prj-locks-label">Active Memory Locks:</span>
            {memRules.length === 0 ? (
              <span className="prj-card-sub" data-testid="prjMemoryLocksEmpty">None scoped to this project yet.</span>
            ) : memRules.map((m) => (
              <span key={m.id} className="badge-pill badge-neutral" data-testid={`prjMemoryLock-${m.id}`} style={{ gap: "4px", display: "inline-flex", alignItems: "center" }}>
                <UiIcon name="lock" size={10} /> {m.title}
                <button
                  type="button"
                  aria-label={`Remove ${m.title}`}
                  data-testid={`prjRemoveMemory-${m.id}`}
                  style={{ border: 0, background: "transparent", color: "inherit", cursor: "pointer", padding: "0 2px", fontSize: "11px", lineHeight: 1 }}
                  onClick={() => {
                    act({ type: "settings/removeMemory", memoryId: m.id });
                    act({ type: "ui/toast", text: `Removed memory lock: ${m.title}` });
                  }}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        </div>

        <div className="project-bundle-grid" data-testid="project-bundle-grid">
          <div className="card od-stack">
            <div className="od-row project-card-head"><strong><UiIcon name="edit" size={14} /> Draft Layer</strong><span className="badge-pill badge-neutral">{countWords(liveBody)} words</span></div>
            <div className="prj-card-title">{liveTitle}</div>
            <p className="od-clamp-3 prj-card-sub">{liveBody}</p>
            <button type="button" className="pill-btn pill-light pill-sm" data-testid="prjModeEntry-write" onClick={() => { act({ type: "studio/setMode", mode: "write" }); go("studio"); }}>Craft &amp; Check in Studio ›</button>
          </div>
          <div className="card od-stack">
            <div className="od-row project-card-head"><strong><UiIcon name="image" size={14} /> Image carousel</strong><span className="badge-pill badge-sky">{s.pictureGallery.length} frame(s)</span></div>
            {/* fix1 B1-F3：按钮紧跟卡片标题，图片 / 占位区在按钮之下（与原型基线截图的可见顺序一致）。 */}
            <button type="button" className="pill-btn pill-light pill-sm" data-testid="prjModeEntry-picture" onClick={() => { act({ type: "studio/setMode", mode: "picture" }); go("studio"); }}>Generate / replace photos ›</button>
            {activePic ? <div className="prj-carousel-img" role="img" aria-label={activePic.alt || activePic.title}></div> : null}
          </div>
          <div className="card od-stack">
            <div className="od-row project-card-head"><strong><UiIcon name="film" size={14} /> Video Storyboard</strong><span className="badge-pill badge-neutral">{shots.length} shots</span></div>
            <div className="prj-card-sub">{shots.filter((sh) => sh.stable).length}/{shots.length} shots stable · Outfit &amp; Face locks active</div>
            <button type="button" className="pill-btn pill-light pill-sm" data-testid="prjModeEntry-video" onClick={() => { act({ type: "studio/setMode", mode: "video" }); go("studio"); }}>Edit Shots &amp; Re-roll ›</button>
          </div>
          <div className="card od-stack">
            <div className="od-row project-card-head"><strong><UiIcon name="music" size={14} /> Audio &amp; Hashtags</strong><span className="badge-pill badge-active">{s.musicBpm} BPM</span></div>
            <div className="hashtag-bar">
              {s.hashtags.slice(0, 4).map((tag) => <span key={tag} className="hashtag-pill prj-tag">{tag}</span>)}
            </div>
            <button type="button" className="pill-btn pill-light pill-sm" data-testid="prjModeEntry-music" onClick={() => { act({ type: "studio/setMode", mode: "music" }); go("studio"); }}>Edit Score &amp; Tags ›</button>
          </div>
        </div>

        <div className="cards-2col">
          <div className="card od-stack">
            <div className="od-row project-card-head">
              <strong><UiIcon name="folder" size={14} /> Linked Assets ({projectAssets.length})</strong>
              <button type="button" className="pill-btn pill-light pill-sm" onClick={() => go("library")}>Manage ›</button>
            </div>
            <div className="od-stack">
              {projectAssets.slice(0, 3).map((it) => (
                <div key={it.id} className="card-subtle od-row prj-row">
                  <div className="od-row prj-row-main">
                    <span className="badge-pill badge-sky">{typeLabel(it.type)}</span>
                    <span className="od-truncate prj-row-title">{it.title}</span>
                  </div>
                  <button type="button" className="pill-btn pill-light pill-sm prj-row-btn" onClick={() => go("studio")}>Studio</button>
                </div>
              ))}
              {projectAssets.length === 0 ? <span className="section-sub prj-empty-note">No assets tagged to this project yet.</span> : null}
            </div>
          </div>
          <div className="card od-stack">
            <div className="od-row project-card-head">
              <strong><UiIcon name="calendar" size={14} /> Project Schedule ({projectEvents.length})</strong>
              <DialogTrigger id="calendarDialog" testid="prjQuickScheduleBtn" className="pill-btn pill-sky pill-sm">+ Slot</DialogTrigger>
            </div>
            <div className="od-stack">
              {projectEvents.slice(0, 3).map((ev) => (
                <button type="button" key={ev.id} data-testid={`prjScheduleRow-${ev.id}`} className="card-subtle od-row prj-row prj-row-btn-wide" onClick={() => act({ type: "ui/openDialog", id: "calendarDialog", payload: { eventId: ev.id, title: ev.title } })}>
                  <span className="od-truncate prj-row-title">{ev.title}</span>
                  <span className={`badge-pill prj-date-badge ${ev.status === "published" ? "badge-active" : "badge-sky"}`}>{ev.date}</span>
                </button>
              ))}
              {projectEvents.length === 0 ? <span className="section-sub prj-empty-note">No Calendar slots scheduled for this project yet.</span> : null}
            </div>
          </div>
        </div>
      </div>

      {rightPanelHidden ? (<button type="button" className="pill-btn pill-sm" data-testid="right-panel-show" aria-expanded={false} aria-label="Show right panel" onClick={toggleRightPanel} style={{position:"fixed",right:16,top:96,zIndex:20}}>Show panel</button>) : null}
      {!rightPanelHidden ? (<div className="card project-copilot-panel" data-testid="project-copilot-panel">
        <div className="od-row copilot-head">
          <div>
            <strong className="copilot-head-title">Project Copilot Chat</strong>
            <div className="copilot-head-sub">Synced with {engineDisplayName(eng, "No engine")} · updates Studio &amp; Canvas</div>
          </div>
          <span className="badge-pill badge-sky">{eng ? engineKindLabel(eng) : "None"}</span><button type="button" className="pill-btn pill-sm" data-testid="right-panel-hide" aria-expanded={true} aria-label="Hide right panel" onClick={toggleRightPanel}>Hide</button>
        </div>
        <div className="project-copilot-stream" data-testid="project-copilot-stream">
          {(thread?.messages ?? []).map((m: ChatMessageWithExtra) => {
            const syncedArtifacts = m.draftId ? getSyncedDraft(m.draftId)?.record?.artifacts : undefined;
            const msgArtifacts: DraftArtifactWire[] =
              (syncedArtifacts && syncedArtifacts.length > 0 ? syncedArtifacts : m.artifacts) ?? [];
            return (
            <div key={m.id} className={`copilot-msg ${m.role}`}>
              <div className="copilot-msg-author">{m.role === "user" ? (readAuthState().user?.name || "You") : engineDisplayName(eng, "Assistant")}</div>
              <div className="copilot-msg-text">{m.text}</div>
              {msgArtifacts.length > 0 ? (
                <div className="od-stack" data-testid={`chat-artifacts-${m.id}`} style={{ "--od-gap": "6px", marginTop: "6px" } as CSSProperties}>
                  {msgArtifacts.map((art) => {
                    const url = resolveArtifactUrl(art);
                    if (!url) return <span key={art.artifact_id} className="badge-pill badge-neutral">Artifact file unavailable</span>;
                    if (art.form === "image") {
                      return <img key={art.artifact_id} src={url} alt={m.text || "Generated image"} data-testid={`chat-artifact-img-${art.artifact_id}`} style={{ maxWidth: "280px", borderRadius: "8px" }} />;
                    }
                    if (art.form === "video") {
                      return <video key={art.artifact_id} src={url} controls data-testid={`chat-artifact-video-${art.artifact_id}`} style={{ maxWidth: "320px", borderRadius: "8px" }} />;
                    }
                    return (
                      <div key={art.artifact_id} className="od-stack" style={{ "--od-gap": "4px" } as CSSProperties}>
                        <span className="badge-pill badge-sky">{art.form === "music" ? "Music" : "Voice"}</span>
                        <audio src={url} controls data-testid={`chat-artifact-audio-${art.artifact_id}`} />
                      </div>
                    );
                  })}
                </div>
              ) : null}
              {m.genStatus === "running" && !m.genError ? (
                <div className="copilot-msg-status" data-testid={`copilot-msg-status-${m.id}`} style={{ fontSize: "11.5px", color: "var(--ink-muted)", marginTop: "4px" }}>
                  Generating...
                </div>
              ) : null}
              {m.genStatus === "cancelled" && !m.genError ? (
                <div className="copilot-msg-status" data-testid={`copilot-msg-cancelled-${m.id}`} style={{ fontSize: "11.5px", color: "var(--ink-muted)", marginTop: "4px" }}>
                  Generation stopped.
                </div>
              ) : null}
              {m.genError ? (
                <div className="chat-msg-error" data-testid={`copilot-msg-error-${m.id}`}>
                  <span>{m.genError}</span>
                  {m.role === "user" ? (
                    <button
                      type="button"
                      className="pill-btn pill-light pill-sm"
                      data-testid={`copilot-msg-retry-${m.id}`}
                      onClick={() => {
                        if (!eng || !eng.engine_id) {
                          setNoEngineNotice(true);
                          return;
                        }
                        act({ type: "chat/updateMessage", messageId: m.id, patch: { genError: undefined, genStatus: "running" } });
                        startCopilotGeneration(m.text, eng.kind, eng.engine_id, m.id);
                      }}
                    >
                      Retry
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="pill-btn pill-light pill-sm"
                    data-testid={`copilot-msg-settings-${m.id}`}
                    onClick={() => {
                      act({ type: "settings/setSection", section: "models", providerTab: eng?.kind === "api" ? "api-providers" : "local-cli" });
                      go("settings");
                    }}
                  >
                    Open execution settings
                  </button>
                </div>
              ) : null}
            </div>
            );
          })}
        </div>
        {noEngineNotice ? (
          <div className="od-cluster" data-testid="prjNoEngineNotice" style={{ fontSize: "12px", color: "var(--ink-muted)", gap: "8px" }}>
            <span>No writing engine configured yet. Add an engine in Settings.</span>
            <button
              type="button"
              className="pill-btn pill-light pill-sm"
              data-testid="prjGoSettingsBtn"
              onClick={() => {
                act({ type: "settings/setSection", section: "models", providerTab: "local-cli" });
                go("settings");
              }}
            >
              Open Settings
            </button>
          </div>
        ) : null}
        {(copilotInFlight || copilotStream || copilotThinking || copilotError || homeGen) ? (
          <div className="od-cluster" data-testid="prjCopilotStatus" style={{ fontSize: "11.5px", color: "var(--ink-muted)", gap: "8px", flexWrap: "wrap" }}>
            {copilotInFlight ? (
              <span data-testid="prjCopilotPhase">
                {thinkingStatusLabel(copilotPhase, Boolean(copilotThinking), Boolean(copilotStream))}
              </span>
            ) : homeGen && (homeGen.phase === "queued" || homeGen.phase === "waiting" || homeGen.phase === "streaming") ? (
              <span data-testid="prjCopilotPhase">
                {thinkingStatusLabel(homeGen.phase, Boolean(homeGen.thinkingText), Boolean(homeGen.streamText))}
                {homeGen.engineLabel ? ` (${homeGen.engineLabel})` : ""}
                {homeGen.progressHint && homeGen.progressHint !== "Generating" ? ` · ${homeGen.progressHint}` : ""}
              </span>
            ) : null}
            {(copilotThinking && !copilotStream) ? (
              <span data-testid="prjCopilotThinking" style={{ fontStyle: "italic", color: "var(--ink-subtle)" }}>
                {copilotThinking.slice(-160)}
              </span>
            ) : (homeGen?.thinkingText && !homeGen.streamText) ? (
              <span data-testid="prjCopilotThinking" style={{ fontStyle: "italic", color: "var(--ink-subtle)" }}>
                {homeGen.thinkingText.slice(-160)}
              </span>
            ) : null}
            {copilotStream ? (
              <span data-testid="prjCopilotStream">{copilotStream.slice(-120)}</span>
            ) : homeGen?.streamText ? (
              <span data-testid="prjCopilotStream">{homeGen.streamText.slice(-120)}</span>
            ) : null}
            {homeGen?.cancel && !copilotInFlight && (homeGen.phase === "queued" || homeGen.phase === "waiting" || homeGen.phase === "streaming") ? (
              <button
                type="button"
                className="pill-btn pill-light pill-sm"
                data-testid="prjHomeGenStopBtn"
                onClick={() => homeGen.cancel?.()}
              >
                Stop
              </button>
            ) : null}
            {copilotError ? <span data-testid="prjCopilotError">{copilotError}</span> : null}
            <ThinkingPanelMeta
              testIdPrefix="prjCopilot"
              personaName={per?.name}
              memoryCount={(wb.settings.memoryEntries ?? []).length}
            />
          </div>
        ) : null}
        <div className="od-cluster">
          {["Sharpen Hook", "Suggest #Tags", "Gen Visual", "3 Video Shots"].map((label) => (
            <button type="button" key={label} data-testid={`prjCopilotChip-${label}`} className="pill-btn pill-light pill-sm copilot-chip" onClick={() => sendCopilot(label)}>{label}</button>
          ))}
        </div>
        <div className="od-row copilot-input-row">
          <input
            className="input"
            type="text"
            data-testid="prjCopilotInput"
            placeholder="Ask Copilot to refine draft, visuals, or storyboard..."
            aria-label="Project Copilot input"
            value={copilotDraft}
            onChange={(e: ChangeEvent<HTMLInputElement>) => setCopilotDraft(e.target.value)}
            onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
              if (e.key === "Enter") { e.preventDefault(); sendCopilot(copilotDraft); }
            }}
          />
          <button type="button" className="pill-btn pill-dark pill-sm" data-testid="prjCopilotSendBtn" onClick={() => (copilotInFlight ? void copilotSessionRef.current?.cancel() : sendCopilot(copilotDraft))}>
            {copilotInFlight ? "Stop" : "Send"}
          </button>
        </div>
      </div>) : null}
      <SecretUnlockModal
        engineId={unlockEngineId}
        onCancel={() => setUnlockEngineId(null)}
        onUnlocked={() => {
          const targetId = unlockEngineId;
          setUnlockEngineId(null);
          notifyEnginesChanged();
          if (targetId && pendingPromptRef.current) {
            startCopilotGeneration(pendingPromptRef.current, "api", targetId);
          }
        }}
      />
    </div>
  );

  return (
    <PageFrame id="project" title={prj.name} subtitle="Brief, deliverables, linked assets, Calendar slots & synced Copilot" badge={prj.name}>
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="This project does not have a brief yet"
        emptyBody="Start a project from Home, or write your creative direction in Project Brief."
        skeleton={<SkeletonProject />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
