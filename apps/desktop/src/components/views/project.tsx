/**
 * project.tsx — 施工图 §2.2 的项目工作台
 *
 * 负责：项目头卡（简报/徽标/里程碑）、bundle 四卡、两张关联列表卡与右侧
 * copilot 面板的视觉骨架及三态；数据取草案 mock。
 * 不负责：项目真实读写与 bridge 调用；不负责三态机制、路由与外壳。
 * 存在理由：项目页是跨 Library/Calendar/Canvas 的枢纽，骨架尺寸固定才能
 * 保证关联卡出现时不跳动。
 */

import { MOCK_CALENDAR, MOCK_LIBRARY_ASSET, MOCK_PROJECT } from "../../bridge-contract.draft";
import { colors, radius, spacing, type as typeTokens } from "../../tokens";
import { PageStates } from "../ui/PageStates";
import { ActionButton, Block, Chip, PageFrame, Panel, TriggerBar, stateFlags, type ViewState } from "./shared";

const ERROR = "项目工作台加载失败：请重试或重启核心";

function SkeletonProject() {
  return (
    <div data-testid="project-skeleton" style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: spacing.xl }}>
      <div style={{ display: "grid", gap: spacing.lg }}>
        <Block w="100%" h={120} id="skeleton-project-head" />
        <div style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: spacing.md }}>
          {[0, 1, 2, 3].map((i) => <Block key={i} w="100%" h={90} />)}
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(2,1fr)", gap: spacing.md }}>
          <Block w="100%" h={140} /><Block w="100%" h={140} />
        </div>
      </div>
      <Block w="100%" h={360} id="skeleton-copilot" />
    </div>
  );
}

export function ProjectView({ state = "populated" }: { state?: ViewState }) {
  const project = MOCK_PROJECT;
  const populated = (
    <div data-testid="project-space-grid" style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: spacing.xl }}>
      <div style={{ display: "grid", gap: spacing.lg, minWidth: 0 }}>
        <Panel id="project-head-card">
          <div style={{ fontSize: typeTokens.pageTitle }}>{project.name}</div>
          <div data-testid="project-badges" style={{ display: "flex", gap: spacing.sm }}>
            <Chip>{project.habit}</Chip><Chip>Weekly</Chip><Chip>Active</Chip><Chip>{project.updated}</Chip>
          </div>
          <div style={{ color: colors.inkMuted, fontSize: typeTokens.caption }}>{project.brief}</div>
          <div data-testid="project-milestones" style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: spacing.sm }}>
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <div key={i} style={{ border: `1px solid ${colors.ruleSoft}`, borderRadius: radius.small, padding: spacing.sm, fontSize: typeTokens.micro }}>
                Milestone {i + 1}
              </div>
            ))}
          </div>
        </Panel>
        <div data-testid="project-bundle-grid" style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: spacing.md }}>
          {["write", "picture", "video", "audio"].map((layer) => (
            <Panel key={layer} id={`project-bundle-${layer}`}>
              <Chip>{layer}</Chip>
              <div style={{ fontSize: typeTokens.label }}>{layer} layer</div>
            </Panel>
          ))}
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(2,1fr)", gap: spacing.md }}>
          <Panel id="project-library-list">
            <div style={{ fontSize: typeTokens.sectionTitle }}>素材</div>
            <div style={{ color: colors.inkMuted, fontSize: typeTokens.caption }}>{MOCK_LIBRARY_ASSET.title}</div>
          </Panel>
          <Panel id="project-calendar-list">
            <div style={{ fontSize: typeTokens.sectionTitle }}>排期</div>
            <div style={{ color: colors.inkMuted, fontSize: typeTokens.caption }}>{MOCK_CALENDAR.events[0].title}</div>
          </Panel>
        </div>
      </div>
      <Panel id="project-copilot-panel">
        <div style={{ fontSize: typeTokens.sectionTitle }}>Project Copilot</div>
        <div data-testid="project-copilot-chips" style={{ display: "flex", flexWrap: "wrap", gap: spacing.sm }}>
          <Chip>Brief</Chip><Chip>Bundle</Chip><Chip>Schedule</Chip><Chip>Promote</Chip>
        </div>
        <div style={{ background: colors.fieldBg, borderRadius: radius.control, padding: spacing.md, color: colors.inkSubtle, fontSize: typeTokens.control }}>
          询问本项目…
        </div>
      </Panel>
    </div>
  );

  return (
    <PageFrame id="project" title="Project" subtitle="Brief · Bundles · Assets · Schedule">
      <TriggerBar
        items={[
          ["pickerDialog", "prjOpenLibraryBtn", "Open library"],
          ["calendarDialog", "prjQuickScheduleBtn", "Quick schedule"],
          ["promoteWorkflowDialog", "prjPromoteWorkflowBtn", "Promote workflow"],
        ]}
      />
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="这个项目还没有简报"
        emptyBody="添加简报、关联素材或新建排期，项目工作台就会完整起来。"
        emptyActions={
          <>
            <ActionButton id="project-empty-brief">添加简报</ActionButton>
            <ActionButton id="project-empty-library">打开素材库</ActionButton>
            <ActionButton id="project-empty-schedule">新建排期</ActionButton>
          </>
        }
        skeleton={<SkeletonProject />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
