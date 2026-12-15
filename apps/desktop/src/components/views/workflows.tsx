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
 * workflows-skeleton / TriggerBar / 空态文案。
 * 数据全部来自 bridge-contract.draft.ts 的 mock（workflows、closedLoop、settings、
 * MOCK_DESTINATIONS），provider 派生逐字照原型（L2777-2832）。
 */

import {
  MOCK_DESTINATIONS,
  MOCK_WORKBENCH,
  type ClosedLoopSignal,
  type Workflow,
  type WorkflowStep,
} from "../../bridge-contract.draft";
import { PageStates } from "../ui/PageStates";
import { PLATFORM_NAME, PLATFORM_SHORT, UiIcon, PlatformMark } from "../icons";
import { ActionButton, Block, PageFrame, TriggerBar, stateFlags, type ViewState } from "./shared";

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
  const workflows = MOCK_WORKBENCH.workflows;
  const wf = workflows.find((w) => w.id === "wf-1") ?? workflows[0];
  const cl = MOCK_WORKBENCH.closedLoop;
  const runStep = MOCK_WORKBENCH.workflowRunStep ?? 0;
  const providerOpts = getProviderOptions();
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
            <button type="button" key={w.id} className={`pill-btn pill-sm ${w.id === wf.id ? "pill-dark" : "pill-outline"}`}>
              {w.name.split(":")[0]}
            </button>
          ))}
        </div>
        <button type="button" className="pill-btn pill-sky pill-sm" id="openNewWfDialogBtn">
          <UiIcon name="plus" size={13} /> New Closed-Loop Workflow
        </button>
      </div>

      <div className="cards-2col" data-testid="workflow-cards-2col">
        <div className="card od-stack" style={{ "--od-gap": "10px" } as React.CSSProperties}>
          <div className="od-row" style={{ justifyContent: "space-between" }}>
            <strong>01–02 · Topic Signals &amp; Value Score</strong>
            <button type="button" className="pill-btn pill-light pill-sm" id="wfPullSignalsBtn"><UiIcon name="refresh" size={12} /> Pull Signals</button>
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
                  <button type="button" className={`pill-btn ${picked ? "pill-dark" : "pill-light"} pill-sm`}>{picked ? "Picked" : "Pick"}</button>
                  <button type="button" className="pill-btn pill-sky pill-sm">Studio ›</button>
                  <button type="button" className="pill-btn pill-outline pill-sm">+ Project</button>
                </div>
              </div>
            );
          })}
          <div className="od-row" style={{ gap: "6px", paddingTop: "4px" }}>
            <input className="input" id="wfNewSignalInput" type="text" placeholder="Add topic idea or news URL..." style={{ padding: "6px 10px", fontSize: "12.5px" }} />
            <button type="button" className="pill-btn pill-light pill-sm" id="wfAddCustomSignalBtn">+ Signal</button>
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
                <button type="button" className={`pill-btn ${an.applied ? "pill-light" : "pill-sky"} pill-sm`} disabled={an.applied}>
                  {an.applied ? "Applied to Memory" : "Apply Insight to Memory"}
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="card od-stack" style={{ "--od-gap": "14px" } as React.CSSProperties}>
        <div className="od-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: "10px" }} data-testid="workflow-head">
          <div style={{ flex: "1", minWidth: "240px" }}>
            <div className="od-cluster" style={{ "--od-gap": "6px", marginBottom: "4px" } as React.CSSProperties}>
              <input className="input" id="wfEditNameInput" type="text" defaultValue={wf.name} aria-label="Workflow name" style={{ fontSize: "15.5px", fontWeight: 700, padding: "4px 9px", flex: "1", minWidth: "220px" }} />
              <input className="input" id="wfEditSchedInput" type="text" defaultValue={wf.schedule} aria-label="Workflow schedule" style={{ width: "165px", padding: "4px 9px", fontSize: "12px" }} />
            </div>
            <div style={{ fontSize: "12px", color: "var(--ink-muted)" }}>Last run · {wf.lastRun}</div>
          </div>
          <div className="od-cluster">
            <span className={`badge-pill ${wf.autoApprove ? "badge-amber" : "badge-active"}`}>
              <UiIcon name={wf.autoApprove ? "bolt" : "lock"} size={10} /> {approvalBadgeLabel(wf.autoApprove)}
            </span>
            <label className="pill-btn pill-light pill-sm" style={{ cursor: "pointer" }} title="Per-workflow approval mode">
              Auto-approve
              <input type="checkbox" style={{ marginLeft: "6px" }} defaultChecked={wf.autoApprove} />
            </label>
            <button type="button" className="pill-btn pill-light pill-sm" id="wfTogglePausedBtn">{wf.paused ? "Resume schedule" : "Pause schedule"}</button>
            <span className="wf-more-anchor">
              <button type="button" className="pill-btn pill-light pill-sm" id="wfMoreBtn" aria-haspopup="true" aria-expanded="false" aria-label="More workflow actions" title="More actions">
                <UiIcon name="more" size={14} />
              </button>
              <div className="composer-popover drop-down align-right wf-more-menu" id="wfMorePopover" role="menu" hidden>
                {wf.sourceBoardId ? (
                  <button type="button" className="popover-option" role="menuitem"><UiIcon name="canvas" size={13} /> Source Canvas</button>
                ) : null}
                <button type="button" className="popover-option" role="menuitem" id="wfDryRunBtn"><UiIcon name="eye" size={13} /> Dry Run</button>
                <button type="button" className="popover-option" role="menuitem" id="wfOpenInStudioBtn"><UiIcon name="sparkles" size={13} /> Open in Studio</button>
                {workflows.length > 1 ? (
                  <>
                    <div className="wf-more-sep"></div>
                    <button type="button" className="popover-option" role="menuitem" id="wfDeleteBtn" style={{ color: "#f87171" }}><UiIcon name="trash" size={13} /> Delete workflow</button>
                  </>
                ) : null}
              </div>
            </span>
          </div>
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
            <button type="button" className="pill-btn pill-light pill-sm" id="wfRunNextBtn">Step {runStep + 1}/{wf.steps.length}</button>
            <button type="button" className="pill-btn pill-dark pill-sm" id="wfRunFullLoopBtn"><UiIcon name="play" size={12} /> Run Full Loop</button>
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
              <button type="button" className="pill-btn pill-light pill-sm">View in Library</button>
              <button type="button" className="pill-btn pill-light pill-sm"><UiIcon name="calendar" size={12} /> Open slot</button>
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
                <button type="button" className="pill-btn pill-light pill-sm" id="wfRejectDistributeBtn">Keep as drafts</button>
                {wf.blockedNoGate ? (
                  <button type="button" className="pill-btn pill-dark pill-sm" id="wfRestoreGateBtn"><UiIcon name="plus" size={12} /> Re-enable 04a</button>
                ) : (
                  <button type="button" className="pill-btn pill-dark pill-sm" id="wfApproveDistributeBtn"><UiIcon name="play" size={12} /> Approve &amp; continue</button>
                )}
              </div>
            </div>
          </div>
        ) : null}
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
              <button type="button" className="pill-btn pill-dark pill-sm" id="wfRestoreGateInlineBtn"><UiIcon name="plus" size={11} /> Re-enable 04a</button>
            ) : null}
            {wf.approvedAt ? <span className="badge-pill badge-active">Approved {wf.approvedAt}</span> : <span className="badge-pill badge-neutral">Not yet approved</span>}
          </div>
        </div>
        <div className="wf-stepper" data-testid="wf-stepper">
          {STAGE_GROUPS.map((sg, sIdx) => (
            <button type="button" key={sg.id} className={`wf-stage-pill ${sIdx < activeIdx ? "done" : sIdx === activeIdx ? "active" : ""}`} style={{ textAlign: "left" }}>
              <strong style={{ fontSize: "12px" }}>{sg.label}</strong>
              <span style={{ fontSize: "11px", color: "var(--ink-muted)" }}>{sg.id === "publish" ? (gateStep ? "You approve first" : "Drafts only") : sg.sub}</span>
            </button>
          ))}
        </div>
        <div className="seg-tabs">
          {["all", "collect", "analyze", "craft", "publish", "evolve"].map((tab) => (
            <button type="button" key={tab} className={`seg-tab ${cl.activeStageTab === tab ? "active" : ""}`}>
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
                    <input type="text" defaultValue={st.title} aria-label="Step title" style={{ width: "auto", minWidth: "200px", flex: "1", padding: "4px 8px", fontWeight: 700, fontSize: "13px", ...(st.enabled ? {} : { textDecoration: "line-through", opacity: 0.55 }) }} />
                    {st.kind === "craft" ? <span className="badge-pill badge-neutral">Optional</span> : null}
                  </div>
                  <input type="text" defaultValue={st.detail ?? ""} aria-label="Step detail" style={{ padding: "4px 8px", fontSize: "12px", color: "var(--ink-muted)", background: "transparent", borderColor: "transparent" }} />
                </div>
                <div className="od-cluster" style={{ flexWrap: "wrap" } as React.CSSProperties}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "11px", color: "var(--ink-muted)" }}>
                    Runs on
                    <select className="select" aria-label={`Runs with, for ${st.title}`} style={{ width: "auto", maxWidth: "200px", padding: "3px 7px", fontSize: "11px" }} defaultValue={st.provider ?? ""}>
                      {providerOpts.map((o) => (
                        <option key={o.id} value={o.id}>{runWithLabel(o)}</option>
                      ))}
                      {st.provider && !providerOpts.some((o) => o.id === st.provider) ? (
                        <option value={st.provider} selected>{providerLabelFor(st.provider)}</option>
                      ) : null}
                    </select>
                  </label>
                  <button type="button" className="pill-btn pill-light pill-sm" aria-label="Move step up">↑</button>
                  <button type="button" className="pill-btn pill-light pill-sm" aria-label="Move step down">↓</button>
                  <button type="button" className="pill-btn pill-outline pill-sm">{st.enabled ? "Enabled" : "Paused"}</button>
                  <button type="button" className="pill-btn pill-danger pill-sm" aria-label="Remove step"><UiIcon name="trash" size={12} /></button>
                </div>
              </div>
            );
          })}
        </div>
        <div className="card-subtle od-row" style={{ flexWrap: "wrap", gap: "8px" } as React.CSSProperties}>
          <select className="select" id="wfAddStepKind" style={{ width: "auto", padding: "6px 10px", fontSize: "12.5px" }}>
            <option value="collect">01 Collect</option>
            <option value="analyze">02 Analyze</option>
            <option value="craft">03 Draft (optional)</option>
            <option value="check">03b Check</option>
            <option value="approval">04a User approval</option>
            <option value="publish">04 Distribute</option>
            <option value="evolve">05 Evolve</option>
          </select>
          <input className="input" id="wfAddStepTitle" type="text" placeholder="New step title..." style={{ flex: "1", minWidth: "170px", padding: "6px 10px" }} />
          <button type="button" className="pill-btn pill-dark pill-sm" id="wfAddStepBtn">+ Add Step</button>
        </div>
      </div>
    </div>
  );

  return (
    <PageFrame id="workflows" title="Workflows" subtitle="01 Collect → 02 Analyze → 03 Draft (optional) → 04 Distribute (approval) → 05 Evolve">
      <TriggerBar
        items={[["workflowDialog", "openNewWfDialogBtn", "New workflow"]]}
      />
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
