/**
 * workflows.tsx — 施工图 §2.9 的闭环工作流
 *
 * 负责：工作流 chips、信号/数据两栏卡、名称与排期输入、approve badge、5 段
 * wf-stepper、四条步骤行与新增步骤条；三种空态（无工作流/无信号/无步骤）。
 * 不负责：真实运行、probe 与 bridge、路由与三态机制。
 * 存在理由：闭环页把信号→草稿→分发→复盘串成一条链，固定步骤条结构才能
 * 让阶段切换只换内容不换骨架。
 */

import { MOCK_CLOSED_LOOP, MOCK_WORKFLOW } from "../../bridge-contract.draft";
import { colors, radius, spacing, type as typeTokens } from "../../tokens";
import { PageStates } from "../ui/PageStates";
import { ActionButton, Block, Chip, PageFrame, Panel, TriggerBar, stateFlags, type ViewState } from "./shared";

const ERROR = "工作流数据加载失败：请重试或重启核心";
const STAGES = ["Collect", "Analyze", "Craft", "Approve", "Distribute"];

function SkeletonWorkflows() {
  return (
    <div data-testid="workflows-skeleton" style={{ display: "grid", gap: spacing.lg }}>
      <div style={{ display: "flex", gap: spacing.sm }}><Block w={110} h={26} /><Block w={130} h={26} /></div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(2,1fr)", gap: spacing.md }}>
        {[0, 1, 2, 3, 4, 5].map((i) => <Block key={i} w="100%" h={64} id={`skeleton-signal-${i}`} />)}
      </div>
      <Block w="100%" h={36} id="skeleton-workflow-head" />
      <div style={{ display: "flex", gap: spacing.sm }}>{STAGES.map((s) => <Block key={s} w={96} h={24} />)}</div>
      {[0, 1, 2, 3].map((i) => <Block key={i} w="100%" h={44} id={`skeleton-step-${i}`} />)}
    </div>
  );
}

export function WorkflowsView({ state = "populated" }: { state?: ViewState }) {
  const workflow = MOCK_WORKFLOW;
  const populated = (
    <div style={{ display: "grid", gap: spacing.lg }}>
      <div data-testid="workflow-chips" style={{ display: "flex", gap: spacing.sm }}>
        <Chip id="workflow-active">{workflow.name}</Chip><ActionButton id="workflow-new">新建工作流</ActionButton>
      </div>
      <div data-testid="workflow-cards-2col" style={{ display: "grid", gridTemplateColumns: "repeat(2,1fr)", gap: spacing.md }}>
        {MOCK_CLOSED_LOOP.signals.map((signal) => (
          <Panel key={signal.id} id={`workflow-signal-${signal.id}`}>
            <div style={{ fontSize: typeTokens.label }}>{signal.title}</div>
            <div style={{ color: colors.accent, fontSize: typeTokens.micro }}>{signal.score}</div>
          </Panel>
        ))}
        {MOCK_CLOSED_LOOP.analytics.map((item) => (
          <Panel key={item.id} id={`workflow-analytics-${item.id}`}>
            <div style={{ fontSize: typeTokens.label }}>{item.title}</div>
            <div style={{ color: colors.inkMuted, fontSize: typeTokens.micro }}>{item.reads} · {item.saves}</div>
          </Panel>
        ))}
      </div>
      <Panel id="workflow-main">
        <div data-testid="workflow-head" style={{ display: "flex", gap: spacing.sm, alignItems: "center" }}>
          <span style={{ fontSize: typeTokens.sectionTitle }}>{workflow.name}</span>
          <Chip>Every Tue & Fri</Chip><Chip>autoApprove: {String(workflow.autoApprove)}</Chip>
        </div>
        <div data-testid="wf-stepper" style={{ display: "flex", gap: spacing.sm }}>
          {STAGES.map((stage, i) => <Chip key={stage} id={`wf-stage-${i}`}>0{i + 1} {stage}</Chip>)}
        </div>
        <div data-testid="wf-steps" style={{ display: "grid", gap: spacing.sm }}>
          {workflow.steps.map((step) => (
            <div key={step.id} data-testid={`wf-step-${step.id}`} style={{ display: "flex", gap: spacing.md, borderBottom: `1px solid ${colors.ruleSoft}`, padding: spacing.sm, borderRadius: radius.small }}>
              <Chip>{step.kind}</Chip>
              <span style={{ fontSize: typeTokens.label }}>{step.title}</span>
              <span style={{ color: colors.inkMuted, fontSize: typeTokens.micro }}>{step.tool}</span>
            </div>
          ))}
        </div>
        <ActionButton id="wf-add-step">新增步骤</ActionButton>
      </Panel>
    </div>
  );

  return (
    <PageFrame id="workflows" title="Workflows" subtitle="Signals · Steps · Approval · Distribution">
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
