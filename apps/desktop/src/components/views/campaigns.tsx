/**
 * campaigns.tsx — 施工图 §2.7 的批量计划
 *
 * 负责：左侧 286px 计划列表与右侧五段结构（计划头 / 5 步 stepper / 01-05
 * 内容区 / 5 行 slot grid / Finalise），以及无 activePlan 的空态。
 * 不负责：批量计划的真实写入与发布确认、bridge、路由与三态机制。
 * 存在理由：原型对 !activePlan() 有显式空分支，骨架保留左右分栏尺寸，
 * 才能在创建计划后无缝替换为真实内容。
 */

import { MOCK_CAMPAIGN } from "../../bridge-contract.draft";
import { colors, layout, radius, spacing, type as typeTokens } from "../../tokens";
import { PageStates } from "../ui/PageStates";
import { ActionButton, Block, Chip, PageFrame, Panel, stateFlags, type ViewState } from "./shared";

const ERROR = "批量计划加载失败：请重试或重启核心";
const STEPS = ["Sources", "Planning", "Slot grid", "Channels", "Finalise"];

function SkeletonCampaigns() {
  return (
    <div data-testid="campaigns-skeleton" style={{ display: "grid", gridTemplateColumns: `${layout.campaignListWidth} 1fr`, gap: spacing.xl }}>
      <div style={{ display: "grid", gap: spacing.sm }}>
        {[0, 1, 2].map((i) => <Block key={i} w="100%" h={72} id={`skeleton-plan-${i}`} />)}
      </div>
      <div style={{ display: "grid", gap: spacing.lg }}>
        <Block w="60%" h={32} id="skeleton-plan-head" />
        <div style={{ display: "flex", gap: spacing.sm }}>{STEPS.map((s) => <Block key={s} w={88} h={24} />)}</div>
        {[0, 1, 2, 3, 4].map((i) => <Block key={i} w="100%" h={44} id={`skeleton-slot-${i}`} />)}
      </div>
    </div>
  );
}

export function CampaignsView({ state = "populated" }: { state?: ViewState }) {
  const plan = MOCK_CAMPAIGN;
  const populated = (
    <div data-testid="campaign-shell" style={{ display: "grid", gridTemplateColumns: `${layout.campaignListWidth} 1fr`, gap: spacing.xl }}>
      <div data-testid="campaign-list" style={{ display: "grid", gap: spacing.sm }}>
        {[0, 1, 2].map((i) => (
          <Panel key={i} id={`camp-plan-${i}`}>
            <div style={{ fontSize: typeTokens.label }}>{i === 0 ? plan.name : `Plan ${i + 1}`}</div>
            <div style={{ color: colors.inkMuted, fontSize: typeTokens.micro }}>{plan.startDate}</div>
          </Panel>
        ))}
      </div>
      <div style={{ display: "grid", gap: spacing.lg, minWidth: 0 }}>
        <div data-testid="campaign-head" style={{ display: "flex", gap: spacing.sm, alignItems: "center" }}>
          <span style={{ fontSize: typeTokens.pageTitle }}>{plan.name}</span>
          <Chip>{plan.kind}</Chip><Chip>{plan.status}</Chip><Chip>{plan.days} days</Chip><Chip>{plan.platforms.length} channels</Chip>
        </div>
        <div data-testid="plan-stepper" style={{ display: "flex", gap: spacing.sm }}>
          {STEPS.map((step, i) => <Chip key={step} id={`plan-step-${i}`}>0{i + 1} {step}</Chip>)}
        </div>
        <div data-testid="camp-grid" style={{ display: "grid", gap: spacing.md }}>
          <Panel id="camp-sources"><div style={{ fontSize: typeTokens.sectionTitle }}>01 Sources</div></Panel>
          <Panel id="camp-planning"><div style={{ fontSize: typeTokens.sectionTitle }}>02 Planning</div></Panel>
          <Panel id="camp-slot-grid">
            <div style={{ fontSize: typeTokens.sectionTitle }}>03 Slot grid</div>
            {[0, 1, 2, 3, 4].map((i) => (
              <div
                key={i}
                data-testid={`plan-day-row-${i}`}
                style={{ display: "flex", justifyContent: "space-between", borderBottom: `1px solid ${colors.ruleSoft}`, padding: spacing.sm, borderRadius: radius.small }}
              >
                <span style={{ fontSize: typeTokens.label }}>Day {i + 1}</span>
                <span style={{ color: colors.inkMuted, fontSize: typeTokens.micro }}>{plan.perDay} slot</span>
              </div>
            ))}
          </Panel>
          <Panel id="camp-channels"><div style={{ fontSize: typeTokens.sectionTitle }}>04 Channels</div></Panel>
          <Panel id="camp-finalise"><div style={{ fontSize: typeTokens.sectionTitle }}>05 Finalise</div><div style={{ color: colors.inkMuted, fontSize: typeTokens.caption }}>最终发布仍需你确认。</div></Panel>
        </div>
      </div>
    </div>
  );

  return (
    <PageFrame id="campaigns" title="Campaigns" subtitle="Batch plans · Slot grid · Finalise">
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="还没有批量计划"
        emptyBody="批量计划用于提前准备数周的排期，最终发布仍需你确认。"
        emptyActions={<ActionButton id="plan-new">新建批量计划</ActionButton>}
        skeleton={<SkeletonCampaigns />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
