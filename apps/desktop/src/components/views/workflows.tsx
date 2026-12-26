/**
 * workflows.tsx — 闭环工作流页（原型 renderWorkflows() 默认态的原样移植）
 *
 * 负责：工作流切换 pill 行（name 冒号前段 + New Closed-Loop Workflow）、
 * cards-2col 双卡（01–02 Topic Signals & Value Score：3 条信号卡 + 添加行；
 * 05 Post Data & Memory Evolution：2 条分析卡）、主卡（名称/排期 input、审批
 * 徽章 + Auto-approve + Pause + ⋯ 菜单锚点、Targets 前 7 平台 pills、locked
 * rules + Step n/m + Run Full Loop、gate 提示行、wf-stepper 5 段、seg-tabs 6
 * tab 过滤、步骤行编辑列表、Add Step 行），以及三态。
 * 不负责：样式（workflows.css.ts）；真实运行/approval 流转、bridge、路由与
 * 三态机制。
 * 存在理由：闭环页把信号→草稿→分发→复盘串成一条链，DOM 与类名照搬原型
 * （L6443-6618），皮肤级联才一致；receipt-strip / awaitingApproval dry-run-card /
 * wfDryRunReport 三块默认态无值不渲染（原型条件分支照搬）。
 * 测试契约保留：workflow-chips / workflow-cards-2col / wf-stepper / wf-steps /
 * workflows-skeleton / 空态文案。
 * 注：TriggerBar（骨架页 affordance）随 b3 原型化移除——原型入口按钮
 * 'New Closed-Loop Workflow'（L6455）已在正文 verbatim 落地。
 * 数据全部来自 bridge-contract.draft.ts 的 mock（workflows、closedLoop、settings、
 * MOCK_DESTINATIONS），provider 派生逐字照原型（L2777-2832）。
 */

import { useEffect, useState } from "react";
import {
  MOCK_DESTINATIONS,
  MOCK_WORKBENCH,
  type ClosedLoopSignal,
  type Workflow,
  type WorkflowStep,
} from "../../bridge-contract.draft";
import { PageStates } from "../ui/PageStates";
import { DarkSelect } from "../ui/DarkSelect";
import { useWorkbenchDataOptional, useWorkbenchDispatchOptional, useWorkbenchUiOptional } from "../state/WorkbenchProvider";
import type { WorkbenchAction } from "../state/actions";
import { navigateTo } from "../navigate";
import { PLATFORM_NAME, PLATFORM_SHORT, UiIcon, PlatformMark } from "../icons";
import { ActionButton, Block, PageFrame, stateFlags, type ViewState } from "./shared";

const ERROR = "工作流数据加载失败：请重试或重启核心";

/// 原型 BASE_ENGINES（L1935）：步骤 provider 回退标签用。
const BASE_ENGINES: Array<{ id: string; name: string }> = [
  { id: "cli-crevv", name: "Crevv CLI" },
  { id: "cli-claude", name: "Claude Code CLI" },
  { id: "llm-sonnet", name: "Claude Sonnet 4.6" },
  { id: "llm-gpt", name: "GPT-5.2" },
  { id: "llm-gemini", name: "Gemini 4 Hydrogen" },
];

/// 原型 plainToolName()（L2777）：工具名去掉 MCP/CLI 后缀。
function plainToolName(n: string): string {
  const s = String(n || "");
  return s.replace(/[\s-]*(MCP|CLI)$/i, "").trim() || s;
}

/// 原型 providerLabelFor()（L2781）。
function providerLabelFor(id: string): string {
  if (!id) return "No provider";
  if (id === "you") return "You (approval)";
  const key = (MOCK_WORKBENCH.settings.apiKeys ?? []).find((k) => k.id === id);
  if (key) return key.name;
  const pc = (MOCK_WORKBENCH.settings.platformClis ?? []).find((p) => p.id === id);
  if (pc) {
    const dest = PLATFORM_NAME[pc.destination];
    return `${dest ?? pc.name} account`;
  }
  const mcp = (MOCK_WORKBENCH.settings.mcpServers ?? []).find((m) => m.id === id);
  if (mcp) return plainToolName(mcp.name);
  const cli = (MOCK_WORKBENCH.settings.installedClis ?? []).find((c) => c.id === id);
  if (cli) return plainToolName(cli.name);
  const eng = BASE_ENGINES.find((e) => e.id === id);
  if (eng) return plainToolName(eng.name);
  const friendly: Record<string, string> = { "cli-xhs-lint": "Claim & continuity check" };
  if (friendly[id]) return friendly[id];
  if (/^cli-/.test(id)) return "Built-in check";
  return id;
}

/// 原型 getProviderOptions()（L2805）。
function getProviderOptions(): Array<{ id: string; kind: string; label: string }> {
  const out = [{ id: "you", kind: "", label: "You (approval gate)" }];
  (MOCK_WORKBENCH.settings.installedClis ?? []).forEach((c) => out.push({ id: c.id, kind: "on this device", label: c.name }));
  (MOCK_WORKBENCH.settings.platformClis ?? []).forEach((p) => {
    const dest = PLATFORM_NAME[p.destination];
    out.push({ id: p.id, kind: "", label: `${dest ?? p.name} account` });
  });
  (MOCK_WORKBENCH.settings.apiKeys ?? []).forEach((k) => out.push({ id: k.id, kind: "your API key", label: k.name }));
  (MOCK_WORKBENCH.settings.mcpServers ?? []).forEach((m) => out.push({ id: m.id, kind: "tool", label: m.name }));
  return out;
}

/// 原型 runWithLabel()（L2817）。
function runWithLabel(o: { kind: string; label: string }): string {
  const name = plainToolName(o.label) || o.label;
  return o.kind ? `${name} · ${o.kind}` : name;
}

/// 原型 approvalBadgeLabel()（L2977）。
function approvalBadgeLabel(auto: boolean): string {
  return auto ? "Auto-approve on" : "Manual approval";
}

/// 原型 workflowGateStep()（L6363）。
function workflowGateStep(wf: Workflow): WorkflowStep | null {
  return wf.steps.find((s) => s.kind === "approval" && s.enabled) ?? null;
}

/// 原型 workflowReceiptLabel()（L6402）。
function workflowReceiptLabel(receipt: NonNullable<Workflow["lastRunReceipt"]>): string {
  return receipt.live
    ? `Scheduled · ${receipt.date}${receipt.time ? `, ${receipt.time}` : ""}`
    : `Draft slot · ${receipt.date}${receipt.time ? `, ${receipt.time}` : ""}`;
}

/// 原型 stageKindBadge（L6445）。
const STAGE_KIND_BADGE: Record<string, { label: string; cls: string }> = {
  collect: { label: "01 Collect", cls: "badge-sky" },
  analyze: { label: "02 Analyze", cls: "badge-violet" },
  craft: { label: "03 Draft", cls: "badge-amber" },
  check: { label: "03b Check", cls: "badge-neutral" },
  approval: { label: "04a Approval", cls: "badge-amber" },
  publish: { label: "04 Distribute", cls: "badge-sky" },
  evolve: { label: "05 Evolve", cls: "badge-active" },
};

/// 原型 wf-stepper 段定义（L6540 附近）。
const STAGE_GROUPS = [
  { id: "collect", label: "01 Collect", sub: "Signals" },
  { id: "analyze", label: "02 Analyze", sub: "Value & Angle" },
  { id: "craft", label: "03 Draft", sub: "Optional stage" },
  { id: "publish", label: "04 Distribute", sub: "" },
  { id: "evolve", label: "05 Evolve", sub: "Data → Memory" },
];

function SkeletonWorkflows() {
  return (
    <div data-testid="workflows-skeleton" style={{ display: "grid", gap: "10px" }}>
      <div style={{ display: "flex", gap: "6px" }}><Block w={110} h={26} /><Block w={130} h={26} /></div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(2,1fr)", gap: "8px" }}>
        {[0, 1, 2, 3, 4, 5].map((i) => <Block key={i} w="100%" h={64} id={`skeleton-signal-${i}`} />)}
      </div>
      <Block w="100%" h={36} id="skeleton-workflow-head" />
      {[0, 1, 2, 3].map((i) => <Block key={i} w="100%" h={44} id={`skeleton-step-${i}`} />)}
    </div>
  );
}

export function WorkflowsView({ state = "populated" }: { state?: ViewState }) {
  // CV-50：有 Provider 读写 store；无 Provider 降级 MOCK，外观零漂移。
  const store = useWorkbenchDataOptional();
  const dispatch = useWorkbenchDispatchOptional();
  const act = (a: WorkbenchAction) => dispatch?.(a);
  const go = (nav: Parameters<typeof navigateTo>[0]) => {
    act({ type: "nav/set", nav });
    navigateTo(nav);
  };
  const workflows = store?.workflows ?? MOCK_WORKBENCH.workflows;
  const wf = workflows.find((w) => w.id === (store?.activeWorkflowId ?? "wf-1")) ?? workflows[0];
  const cl = store?.closedLoop ?? MOCK_WORKBENCH.closedLoop;
  const runStep = store?.workflowRunStep ?? MOCK_WORKBENCH.workflowRunStep ?? 0;
  const ui = useWorkbenchUiOptional();
  const moreOpen = ui?.workflowMoreOpen ?? false;
  const [signalDraft, setSignalDraft] = useState("");
  const [newStepKind, setNewStepKind] = useState("collect");
  const [newStepTitle, setNewStepTitle] = useState("");

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("#wfMorePopover") || target?.closest("#wfMoreBtn")) return;
      act({ type: "workflow/setMoreMenu", open: false });
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") act({ type: "workflow/setMoreMenu", open: false });
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [moreOpen]);

  const closeMoreMenu = () => act({ type: "workflow/setMoreMenu", open: false });

  /// W14 / 原型 L6375-6380：approve 生成运行回执，使 receipt-strip 与两个落点按钮可达。
  /// id 由本调用方生成（reducer 纯函数不造 id）；CV-50 不做真实运行，title 取名称冒号前段。
  const approveWithReceipt = (workflowId: string) => {
    if (!wf) return;
    const stamp = Date.now();
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    act({
      type: "workflow/approve",
      workflowId,
      receipt: {
        assetId: `asset-run-${stamp}`,
        eventId: `ev-run-${stamp}`,
        title: (wf.name || "Workflow run").split(":")[0].trim() || "Workflow run",
        live: true,
        date: tomorrow.toISOString().slice(0, 10),
        time: "09:00",
      },
    });
  };
  const addSignal = () => {
    const title = signalDraft.trim();
    if (!title) return;
    // CV-76 W03：空/纯空白/重复标题不新增（AC-76-W03-2）；重复以标题去重。
    if (cl.signals.some((s) => s.title.trim() === title)) return;
    act({
      type: "closedLoop/addSignal",
      signal: { id: `sig-custom-${Date.now()}`, score: 70, source: "Manual", title, angle: title },
    });
    setSignalDraft("");
    act({ type: "ui/toast", text: `Added signal "${title}"` });
  };
  const pullSignals = () => {
    act({
      type: "closedLoop/pullSignals",
      signals: [{ id: `sig-pull-${Date.now()}`, score: 88, source: "Live scan", title: "Fresh audience signal", angle: "Turn a fresh trend into a post" }],
    });
  };
  const providerOpts = getProviderOptions();
  if (!wf) {
    return (
      <PageFrame id="workflows" title="Workflows" subtitle="01 Collect → 02 Analyze → 03 Draft (optional) → 04 Distribute (approval) → 05 Evolve">
        <div className="card od-stack" data-testid="workflows-empty-state" style={{ alignItems: "flex-start", gap: "12px", padding: "28px" }}>
          <strong style={{ fontSize: "16px" }}>No workflows yet</strong>
          <p className="section-sub" style={{ margin: 0 }}>Create a closed-loop workflow to connect signals, drafting, approval, and distribution.</p>
          <button type="button" className="pill-btn pill-dark pill-sm" id="openNewWfDialogBtn" data-testid="wfNewBtn" onClick={() => act({ type: "ui/openDialog", id: "workflowDialog", payload: {} })}>
            <UiIcon name="plus" size={13} /> New Closed-Loop Workflow
          </button>
        </div>
      </PageFrame>
    );
  }
  const gateStep = workflowGateStep(wf);
  const filteredSteps = cl.activeStageTab === "all" ? wf.steps : wf.steps.filter((st) => st.kind === cl.activeStageTab || (cl.activeStageTab === "craft" && st.kind === "check") || (cl.activeStageTab === "publish" && st.kind === "approval"));
  const curStepObj = wf.steps[runStep] ?? wf.steps[0];
  const curKind = curStepObj ? (curStepObj.kind === "check" ? "craft" : curStepObj.kind === "approval" ? "publish" : curStepObj.kind) : "collect";
  const activeIdx = ["collect", "analyze", "craft", "publish", "evolve"].indexOf(curKind);

  const populated = (
    <div className="od-stack" style={{ "--od-gap": "16px" } as React.CSSProperties}>
      <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap" }} data-testid="workflow-chips">
        <div className="od-cluster">
          {workflows.map((w) => (
            <button type="button" key={w.id} className={`pill-btn pill-sm ${w.id === wf.id ? "pill-dark" : "pill-outline"}`} aria-pressed={w.id === wf.id} data-active={w.id === wf.id ? "true" : "false"} data-testid={`wfChip-${w.id}`} onClick={() => { if (w.id !== wf.id) act({ type: "workflow/setActive", workflowId: w.id }); }}>
              {w.name.split(":")[0]}
            </button>
          ))}
        </div>
        <button type="button" className="pill-btn pill-sky pill-sm" id="openNewWfDialogBtn" data-testid="wfNewBtn" onClick={() => act({ type: "ui/openDialog", id: "workflowDialog", payload: {} })}>
          <UiIcon name="plus" size={13} /> New Closed-Loop Workflow
        </button>
      </div>

      <div className="cards-2col" data-testid="workflow-cards-2col">
        <div className="card od-stack" style={{ "--od-gap": "10px" } as React.CSSProperties}>
          <div className="od-row" style={{ justifyContent: "space-between" }}>
            <strong>01–02 · Topic Signals &amp; Value Score</strong>
            <button type="button" className="pill-btn pill-light pill-sm" id="wfPullSignalsBtn" data-testid="wfPullSignalsBtn" onClick={pullSignals}><UiIcon name="refresh" size={12} /> Pull Signals</button>
          </div>
          {cl.signals.map((sig: ClosedLoopSignal) => {
            const picked = cl.selectedSignalId === sig.id;
            return (
              <div key={sig.id} className="card-subtle od-row" style={{ justifyContent: "space-between", gap: "10px", borderColor: picked ? "var(--sky-accent)" : "var(--rule-light)" }}>
                <div>
                  <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
                    <span className="badge-pill badge-sky">{sig.score}/100</span>
                    <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>{sig.source}</span>
                  </div>
                  <div style={{ fontSize: "13px", fontWeight: 700, marginTop: "3px" }}>{sig.title}</div>
                  <div style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>Angle: {sig.angle}</div>
                </div>
                <div className="od-cluster" style={{ "--od-gap": "5px", flexShrink: 0 } as React.CSSProperties}>
                  <button type="button" className={`pill-btn ${picked ? "pill-dark" : "pill-light"} pill-sm`} data-testid={`wfPickSignal-${sig.id}`} onClick={() => act({ type: "closedLoop/selectSignal", signalId: sig.id })}>{picked ? "Picked" : "Pick"}</button>
                  <button type="button" className="pill-btn pill-sky pill-sm" data-testid={`wfSignalStudio-${sig.id}`} onClick={() => go("studio")}>Studio ›</button>
                  <button type="button" className="pill-btn pill-outline pill-sm" data-testid={`wfSignalProject-${sig.id}`} onClick={() => go("project")}>+ Project</button>
                </div>
              </div>
            );
          })}
          <div className="od-row" style={{ gap: "6px", paddingTop: "4px" }}>
            <input className="input" id="wfNewSignalInput" data-testid="wfNewSignalInput" type="text" placeholder="Add topic idea or news URL..." style={{ padding: "6px 10px", fontSize: "12.5px" }} value={signalDraft} onChange={(e) => setSignalDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addSignal(); } }} />
            <button type="button" className="pill-btn pill-light pill-sm" id="wfAddCustomSignalBtn" data-testid="wfAddSignalBtn" onClick={addSignal}>+ Signal</button>
          </div>
        </div>
        <div className="card od-stack" style={{ "--od-gap": "10px" } as React.CSSProperties}>
          <div className="od-row" style={{ justifyContent: "space-between" }}>
            <strong>05 · Post Data &amp; Memory Evolution</strong>
            <span className="badge-pill badge-active">Feedback Loop</span>
          </div>
          {cl.analytics.map((an) => (
            <div key={an.id} className="card-subtle od-stack" style={{ "--od-gap": "6px" } as React.CSSProperties}>
              <div className="od-row" style={{ justifyContent: "space-between" }}>
                <strong style={{ fontSize: "13px" }}>{an.title}</strong>
                <span style={{ fontFamily: "var(--font-mono)", fontSize: "11.5px" }}>{an.reads} · {an.saves} saves</span>
              </div>
              <div style={{ fontSize: "12px", color: "var(--ink-ui)" }}>{an.insight}</div>
              <div className="od-row" style={{ justifyContent: "flex-end" }}>
                <button type="button" className={`pill-btn ${an.applied ? "pill-light" : "pill-sky"} pill-sm`} disabled={an.applied} data-nav="settings" data-testid={`wfApplyInsight-${an.id}`} onClick={() => {
                  act({ type: "closedLoop/applyInsight", insightId: an.id });
                  act({ type: "ui/toast", text: `Applied insight "${an.id}" to Memory` });
                  go("settings");
                }}>
                  {an.applied ? "Applied to Memory" : "Apply Insight to Memory"}
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="card od-stack" style={{ "--od-gap": "14px" } as React.CSSProperties}>
        <div className="od-stack" style={{ "--od-gap": "4px" } as React.CSSProperties}>
          <div className="od-row wf-head-row" data-testid="workflow-head">
            <div className="od-cluster wf-head-inputs" style={{ "--od-gap": "6px", flex: "1", minWidth: "240px" } as React.CSSProperties}>
              <input className="input" id="wfEditNameInput" data-testid="wfNameInput" type="text" value={wf.name} aria-label="Workflow name" onChange={(e) => act({ type: "workflow/update", workflowId: wf.id, patch: { name: e.target.value } })} style={{ fontSize: "15.5px", fontWeight: 700, padding: "0 9px", flex: "1", minWidth: "220px" }} />
              <input className="input" id="wfEditSchedInput" data-testid="wfScheduleInput" type="text" value={wf.schedule} aria-label="Workflow schedule" onChange={(e) => act({ type: "workflow/update", workflowId: wf.id, patch: { schedule: e.target.value } })} style={{ width: "165px", padding: "0 9px", fontSize: "12px" }} />
            </div>
            <div className="od-cluster wf-head-actions">
              <span className={`badge-pill ${wf.autoApprove ? "badge-amber" : "badge-active"}`}>
                <UiIcon name={wf.autoApprove ? "bolt" : "lock"} size={10} /> {approvalBadgeLabel(wf.autoApprove)}
              </span>
              <label className="pill-btn pill-light pill-sm wf-auto-approve-label" title="Per-workflow approval mode">
                <span>Auto-approve</span>
                <input type="checkbox" data-testid="wfAutoApprove" checked={wf.autoApprove} onChange={(e) => { act({ type: "workflow/setAutoApprove", workflowId: wf.id, value: e.target.checked }); act({ type: "ui/toast", text: e.target.checked ? "Auto-approve on" : "Auto-approve off" }); }} />
              </label>
              <button type="button" className="pill-btn pill-light pill-sm" id="wfTogglePausedBtn" data-testid="wfPauseBtn" data-demo="true" onClick={() => act({ type: "ui/toast", text: "Pause schedule (demo mode — scheduling preview only)" })}>{wf.paused ? "Resume schedule" : "Pause schedule"}</button>
              <span className="wf-more-anchor">
                <button type="button" className="pill-btn pill-light pill-sm" id="wfMoreBtn" data-testid="wfMoreBtn" aria-haspopup="true" aria-expanded={moreOpen} aria-label="More workflow actions" title="More actions" onClick={() => act({ type: "workflow/toggleMoreMenu" })}>
                  <UiIcon name="more" size={14} />
                </button>
                <div className="composer-popover drop-down align-right wf-more-menu" id="wfMorePopover" role="menu" hidden={!moreOpen}>
                  {wf.sourceBoardId ? (
                    <button type="button" className="popover-option" role="menuitem" data-testid="wfSourceCanvasBtn" onClick={() => { closeMoreMenu(); go("canvas"); }}><UiIcon name="canvas" size={13} /> Source Canvas</button>
                  ) : null}
                  <button type="button" className="popover-option" role="menuitem" id="wfDryRunBtn" data-testid="wfDryRunBtn" data-demo="true" onClick={() => { closeMoreMenu(); act({ type: "ui/toast", text: "Dry run (demo only — no workflow state written)" }); }}><UiIcon name="eye" size={13} /> Dry Run</button>
                  <button type="button" className="popover-option" role="menuitem" id="wfOpenInStudioBtn" data-testid="wfOpenStudioBtn" onClick={() => { closeMoreMenu(); go("studio"); }}><UiIcon name="sparkles" size={13} /> Open in Studio</button>
                  <div className="wf-more-sep"></div>
                  <button type="button" className="popover-option" role="menuitem" id="wfDeleteBtn" data-testid="wfDeleteBtn" style={{ color: "#f87171" }} onClick={() => {
                    closeMoreMenu();
                    act({ type: "ui/openDialog", id: "workflowDialog", payload: { deleteId: wf.id } });
                  }}><UiIcon name="trash" size={13} /> Delete workflow</button>
                </div>
              </span>
            </div>
          </div>
          <div style={{ fontSize: "12px", color: "var(--ink-muted)" }}>Last run · {wf.lastRun}</div>
        </div>
        <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
          <div className="od-cluster" style={{ "--od-gap": "5px" } as React.CSSProperties}>
            <span style={{ fontSize: "11.5px", fontWeight: 700, color: "var(--ink-muted)" }}>Targets:</span>
            {MOCK_DESTINATIONS.slice(0, 7).map((p) => {
              const on = (wf.platforms || []).includes(p.id);
              return (
                <button type="button" key={p.id} className={`pill-btn pill-sm ${on ? "pill-dark" : "pill-light"}`} style={{ padding: "3px 8px", fontSize: "11px" }} title={PLATFORM_NAME[p.id] ?? p.id} aria-label={PLATFORM_NAME[p.id] ?? p.id}>
                  <PlatformMark id={p.id} size={10} /> {PLATFORM_SHORT[p.id] ?? p.id}
                </button>
              );
            })}
          </div>
          <div className="wf-run-row">
            {wf.frozenRules?.length ? (
              <span className="badge-pill badge-sky" title="Locked rules this loop must respect">
                <UiIcon name="lock" size={10} /> {wf.frozenRules.length} locked rule{wf.frozenRules.length === 1 ? "" : "s"}
              </span>
            ) : null}
            <button type="button" className="pill-btn pill-light pill-sm" id="wfRunNextBtn" data-testid="wfRunNextBtn" onClick={() => {
              const next = (runStep + 1) % Math.max(1, wf.steps.length);
              act({ type: "workflow/setRunStep", step: next });
              act({ type: "ui/toast", text: `Step ${next + 1}/${wf.steps.length}` });
            }}>Step {runStep + 1}/{wf.steps.length}</button>
            <button type="button" className="pill-btn pill-dark pill-sm" id="wfRunFullLoopBtn" data-testid="wfRunFullLoopBtn" onClick={() => {
              act({ type: "workflow/setRunStep", step: wf.steps.length - 1 });
              approveWithReceipt(wf.id);
              act({ type: "ui/toast", text: `Full loop complete · ${wf.steps.length} steps` });
            }}><UiIcon name="play" size={12} /> Run Full Loop</button>
          </div>
        </div>
        {wf.lastRunReceipt ? (
          <div className="receipt-strip">
            <div className="od-stack" style={{ "--od-gap": "3px", minWidth: 0, flex: "1 1 320px" } as React.CSSProperties}>
              <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
                <span className="badge-pill badge-neutral" style={{ fontSize: "10px" }}><UiIcon name="workflow" size={10} /> Automated</span>
                <span className={`badge-pill ${wf.lastRunReceipt.live ? "badge-sky" : "badge-amber"}`}>{workflowReceiptLabel(wf.lastRunReceipt)}</span>
                <strong className="od-truncate" style={{ fontSize: "12.5px" }}>{wf.lastRunReceipt.title}</strong>
              </div>
              <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>Saved from the last run.</span>
            </div>
            <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
              <button type="button" className="pill-btn pill-light pill-sm" data-testid="wfViewLibraryBtn" onClick={() => act({ type: "workflow/openReceiptAsset", assetTitle: wf.lastRunReceipt!.title })}>View in Library</button>
              <button type="button" className="pill-btn pill-light pill-sm" data-testid="wfOpenSlotBtn" onClick={() => act({ type: "workflow/openReceiptEvent", eventId: wf.lastRunReceipt!.eventId })}><UiIcon name="calendar" size={12} /> Open slot</button>
            </div>
          </div>
        ) : null}
        {wf.awaitingApproval ? (
          <div className="dry-run-card" style={{ borderColor: wf.blockedNoGate ? "var(--amber-accent)" : "var(--sky-accent)", background: wf.blockedNoGate ? "var(--amber-bg)" : "var(--sky-soft)" }}>
            <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "10px" }}>
              <div className="od-stack" style={{ "--od-gap": "3px" } as React.CSSProperties}>
                {wf.blockedNoGate ? (
                  <>
                    <div className="od-cluster"><span className="badge-pill badge-amber"><UiIcon name="lock" size={10} /> 04a is off</span><strong style={{ fontSize: "13.5px" }}>This run can only leave drafts</strong></div>
                    <span style={{ fontSize: "12px", color: "var(--ink-ui)" }}>Without an enabled 04a approval step, Crevv will not add scheduled or published items. Re-enable the step to schedule live.</span>
                  </>
                ) : (
                  <>
                    <div className="od-cluster"><span className="badge-pill badge-amber"><UiIcon name="lock" size={10} /> Approval required</span><strong style={{ fontSize: "13.5px" }}>Loop stopped before Distribute</strong></div>
                    <span style={{ fontSize: "12px", color: "var(--ink-ui)" }}>Drafts and previews are ready. Nothing is scheduled or sent until you approve.</span>
                  </>
                )}
                <div className="od-cluster" style={{ "--od-gap": "4px" } as React.CSSProperties}>
                  <span className="badge-pill badge-neutral" style={{ fontSize: "10px" }}>{(wf.platforms || []).length} destinations</span>
                  {(wf.platforms || []).slice(0, 8).map((pid) => (
                    <PlatformMark key={pid} id={pid} size={11} />
                  ))}
                  <span style={{ fontSize: "11px", color: "var(--ink-subtle)" }}>Distribution plan · {wf.name.split(":")[0]}</span>
                </div>
              </div>
              <div className="od-cluster">
                <button type="button" className="pill-btn pill-light pill-sm" id="wfRejectDistributeBtn" data-testid="wfKeepDraftsBtn" onClick={() => act({ type: "workflow/keepDrafts", workflowId: wf.id })}>Keep as drafts</button>
                {wf.blockedNoGate ? (
                  <button type="button" className="pill-btn pill-dark pill-sm" id="wfRestoreGateBtn" data-testid="wfRestoreGateBtn" onClick={() => act({ type: "workflow/restoreGate", workflowId: wf.id })}><UiIcon name="plus" size={12} /> Re-enable 04a</button>
                ) : (
                  <button type="button" className="pill-btn pill-dark pill-sm" id="wfApproveDistributeBtn" data-testid="wfApproveBtn" onClick={() => approveWithReceipt(wf.id)}><UiIcon name="play" size={12} /> Approve &amp; continue</button>
                )}
              </div>
            </div>
          </div>
        ) : null}
        <div className="wf-stepper" data-testid="wf-stepper">
          {STAGE_GROUPS.map((sg, sIdx) => (
            <button type="button" key={sg.id} className={`wf-stage-pill ${sIdx < activeIdx ? "done" : sIdx === activeIdx ? "active" : ""}`} style={{ textAlign: "left" }}>
              <strong style={{ fontSize: "12px" }}>{sg.label}</strong>
              <span style={{ fontSize: "11px", color: "var(--ink-muted)" }}>{sg.id === "publish" ? (gateStep ? "You approve first" : "Drafts only") : sg.sub}</span>
            </button>
          ))}
        </div>
        <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "6px", padding: "8px 10px", background: "var(--ground-subtle)", borderRadius: "10px" }}>
          <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
            <UiIcon name="lock" size={11} />{" "}
            {gateStep ? (
              <>This loop stops at <strong>04a User approval</strong> before Distribute — unless Auto-approve is on for this workflow.</>
            ) : (
              <><strong>04a User approval is switched off.</strong> A run may only leave drafts; re-enable the step to schedule live.</>
            )}
          </span>
          <div className="od-cluster" style={{ "--od-gap": "6px" } as React.CSSProperties}>
            {!gateStep ? (
              <button type="button" className="pill-btn pill-dark pill-sm" id="wfRestoreGateInlineBtn" data-testid="wfRestoreGateInlineBtn" onClick={() => act({ type: "workflow/restoreGate", workflowId: wf.id })}><UiIcon name="plus" size={11} /> Re-enable 04a</button>
            ) : null}
            {wf.approvedAt ? <span className="badge-pill badge-active">Approved {wf.approvedAt}</span> : <span className="badge-pill badge-neutral">Not yet approved</span>}
          </div>
        </div>
        <div className="seg-tabs">
          {["all", "collect", "analyze", "craft", "publish", "evolve"].map((tab) => (
            <button type="button" key={tab} className={`seg-tab ${cl.activeStageTab === tab ? "active" : ""}`} data-testid={`wfStage-${tab}`} onClick={() => act({ type: "closedLoop/setStage", tab })}>
              {tab === "all" ? "All Stages" : tab === "craft" ? "Draft (optional)" : tab === "publish" ? "Distribute" : tab[0].toUpperCase() + tab.slice(1)}
            </button>
          ))}
        </div>
        <div className="od-stack" style={{ "--od-gap": "8px" } as React.CSSProperties} data-testid="wf-steps">
          {filteredSteps.map((st) => {
            const kb = STAGE_KIND_BADGE[st.kind] ?? STAGE_KIND_BADGE.craft;
            const isCur = st.id === curStepObj?.id;
            return (
              <div key={st.id} className="card-subtle od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "10px", borderColor: isCur ? "var(--sky-accent)" : "var(--rule-light)" }}>
                <div className="od-stack" style={{ "--od-gap": "4px", flex: "1 1 280px" } as React.CSSProperties}>
                  <div className="od-cluster">
                    <span className={`badge-pill ${kb.cls}`}>{kb.label}</span>
                    <input type="text" className="input" data-testid={`wfStepTitle-${st.id}`} value={st.title} aria-label="Step title" onChange={(e) => act({ type: "workflow/updateStep", workflowId: wf.id, stepId: st.id, patch: { title: e.target.value } })} style={{ width: "auto", minWidth: "200px", flex: "1", padding: "4px 8px", fontWeight: 700, fontSize: "13px", ...(st.enabled ? {} : { textDecoration: "line-through", opacity: 0.7 }) }} />
                    {st.kind === "craft" ? <span className="badge-pill badge-neutral">Optional</span> : null}
                  </div>
                  <input type="text" className="input" data-testid={`wfStepDetail-${st.id}`} value={st.detail ?? ""} aria-label="Step detail" onChange={(e) => act({ type: "workflow/updateStep", workflowId: wf.id, stepId: st.id, patch: { detail: e.target.value } })} style={{ padding: "4px 8px", fontSize: "12px", color: "var(--ink-muted)", background: "transparent", borderColor: "transparent" }} />
                </div>
                <div className="od-cluster" style={{ flexWrap: "wrap" } as React.CSSProperties}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "11px", color: "var(--ink-muted)" }}>
                    Runs on
                    <DarkSelect className="select" data-testid={`wfStepProvider-${st.id}`} aria-label={`Runs with, for ${st.title}`} style={{ width: "auto", maxWidth: "200px", padding: "3px 8px", fontSize: "11px" }} value={st.provider ?? ""} onChange={(e) => act({ type: "workflow/updateStep", workflowId: wf.id, stepId: st.id, patch: { provider: e.target.value } })}>
                      {providerOpts.map((o) => (
                        <option key={o.id} value={o.id}>{runWithLabel(o)}</option>
                      ))}
                      {st.provider && !providerOpts.some((o) => o.id === st.provider) ? (
                        <option value={st.provider}>{providerLabelFor(st.provider)}</option>
                      ) : null}
                    </DarkSelect>
                  </label>
                  <button type="button" className="pill-btn pill-light pill-sm" data-testid={`wfStepUp-${st.id}`} onClick={() => act({ type: "workflow/moveStep", workflowId: wf.id, stepId: st.id, direction: "up" })}>↑</button>
                  <button type="button" className="pill-btn pill-light pill-sm" data-testid={`wfStepDown-${st.id}`} onClick={() => act({ type: "workflow/moveStep", workflowId: wf.id, stepId: st.id, direction: "down" })}>↓</button>
                  <button type="button" className="pill-btn pill-outline pill-sm" data-testid={`wfStepToggle-${st.id}`} onClick={() => act({ type: "workflow/updateStep", workflowId: wf.id, stepId: st.id, patch: { enabled: !st.enabled } })}>{st.enabled ? "Enabled" : "Paused"}</button>
                  <button type="button" className="pill-btn pill-danger pill-sm" aria-label="Remove step" data-testid={`wfStepRemove-${st.id}`} onClick={() => act({ type: "workflow/removeStep", workflowId: wf.id, stepId: st.id })}><UiIcon name="trash" size={12} /></button>
                </div>
              </div>
            );
          })}
        </div>
        <div className="card-subtle od-row" style={{ flexWrap: "wrap", gap: "8px" } as React.CSSProperties}>
          <DarkSelect className="select" id="wfAddStepKind" data-testid="wfAddStepKind" value={newStepKind} onChange={(e) => setNewStepKind(e.target.value)} style={{ width: "auto", padding: "6px 10px", fontSize: "12.5px" }}>
            <option value="collect">01 Collect</option>
            <option value="analyze">02 Analyze</option>
            <option value="craft">03 Draft (optional)</option>
            <option value="check">03b Check</option>
            <option value="approval">04a User approval</option>
            <option value="publish">04 Distribute</option>
            <option value="evolve">05 Evolve</option>
          </DarkSelect>
          <input className="input" id="wfAddStepTitle" data-testid="wfAddStepTitle" type="text" placeholder="New step title..." style={{ flex: "1", minWidth: "170px", padding: "6px 10px" }} value={newStepTitle} onChange={(e) => setNewStepTitle(e.target.value)} />
          <button type="button" className="pill-btn pill-dark pill-sm" id="wfAddStepBtn" data-testid="wfAddStepBtn" onClick={() => {
            const title = newStepTitle.trim();
            if (!title) return;
            // CV-76 W13：新 step id 不与现有重复（AC-76-W13-3 无重复 step id）。
            let id = `step-${Date.now()}`;
            if (wf.steps.some((s) => s.id === id)) id = `step-${Date.now()}-${wf.steps.length}`;
            act({
              type: "workflow/addStep",
              workflowId: wf.id,
              step: { id, kind: newStepKind as WorkflowStep["kind"], title, detail: "", provider: "", tool: "", enabled: true },
            });
            setNewStepTitle("");
          }}>+ Add Step</button>
        </div>
      </div>
    </div>
  );

  return (
    <PageFrame id="workflows" title="Workflows" subtitle="01 Collect → 02 Analyze → 03 Draft (optional) → 04 Distribute (approval) → 05 Evolve">
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="还没有闭环工作流：新建一条，或把画布节点锁定后提升为工作流。"
        emptyBody="还没有话题信号，点击 Pull Signals 或手动添加。该阶段没有步骤，切换其他阶段或新增一步。"
        emptyActions={<><ActionButton id="workflow-empty-new">新建工作流</ActionButton><ActionButton id="workflow-empty-signals">Pull Signals</ActionButton></>}
        skeleton={<SkeletonWorkflows />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
