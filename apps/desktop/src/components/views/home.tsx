/**
 * home.tsx — 施工图 §2.1 的四步工作台
 *
 * 负责：Home 的首屏视觉（hero / 四站点 / thread chips / chat stream /
 * composer）与三态；数据只取 bridge-contract.draft.ts 的 mock。
 * 不负责：核心连接状态与 MCP 预热（那是 components/pages.tsx 的旧 HomePage，
 * 保留给既有 AC 测试，本页不接 bridge）；不负责路由与三态机制本身。
 * 存在理由：Home 是默认落地页，施工图要求四站点与会话流有固定骨架，避免
 * 布局抖动。
 */

import { HOME_STEPS } from "../../nav";
import { MOCK_WORKBENCH } from "../../bridge-contract.draft";
import { colors, fonts, radius, spacing, type as typeTokens } from "../../tokens";
import { PageStates } from "../ui/PageStates";
import { ActionButton, Block, Chip, PageFrame, Panel, TriggerBar, stateFlags, type ViewState } from "./shared";

const ERROR = "会话加载失败：请确认 crevv-core 正在运行";

function SkeletonHome() {
  return (
    <div data-testid="home-skeleton" style={{ display: "grid", gap: spacing.lg }}>
      <div style={{ display: "flex", gap: spacing.sm }}>
        <Block w={90} h={24} id="skeleton-thread-1" />
        <Block w={90} h={24} id="skeleton-thread-2" />
        <Block w={90} h={24} id="skeleton-thread-3" />
      </div>
      <Block w="55%" h={32} id="skeleton-hero" />
      <div style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: spacing.sm }}>
        {HOME_STEPS.map((step) => <Block key={step.id} w="100%" h={64} />)}
      </div>
      <Block w="80%" h={48} />
      <Block w="65%" h={48} />
      <Block w="100%" h={56} id="skeleton-composer" />
    </div>
  );
}

export function HomeView({ state = "populated" }: { state?: ViewState }) {
  const project = MOCK_WORKBENCH.projects[0];
  const populated = (
    <div style={{ display: "grid", gap: spacing["4xl"] }}>
      <div data-testid="home-hero" style={{ display: "grid", gap: spacing.xs }}>
        <div style={{ fontSize: typeTokens.hero, fontWeight: 700, letterSpacing: "-0.4px" }}>
          {project.name}
        </div>
        <div style={{ color: colors.inkMuted, fontSize: typeTokens.caption }}>{project.brief}</div>
      </div>
      <div data-testid="home-threads" style={{ display: "flex", gap: spacing.sm }}>
        <Chip id="home-thread-active">Morning Pour & 35mm</Chip>
        <Chip>Harbor Noir Ch.4</Chip>
        <Chip>Q4 Creator Audio Series</Chip>
      </div>
      <div data-testid="home-path" style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: spacing.sm }}>
        {HOME_STEPS.map((step, index) => (
          <div
            key={step.id}
            data-testid={`home-path-${step.id}`}
            style={{
              background: colors.surfaceCard,
              border: `1px solid ${colors.hair}`,
              borderRadius: radius.inner,
              padding: spacing.lg,
            }}
          >
            <div style={{ color: colors.accent, fontFamily: fonts.mono, fontSize: typeTokens.micro }}>{index + 1}</div>
            <div style={{ fontSize: typeTokens.label, marginTop: spacing.xs }}>{step.label}</div>
            <div style={{ color: colors.inkMuted, fontSize: typeTokens.micro }}>{step.detail}</div>
          </div>
        ))}
      </div>
      <div data-testid="chat-stream" style={{ display: "grid", gap: spacing.md }}>
        <div data-testid="chat-bubble-1" style={{ background: colors.surfaceCard, borderRadius: radius.inner, padding: spacing.lg, color: colors.inkUi, fontSize: typeTokens.body }}>
          Workbench ready. Pick a CLI, draft a piece, choose where it goes, then confirm.
        </div>
        <div data-testid="chat-bubble-2" style={{ background: colors.surfaceFloat, borderRadius: radius.inner, padding: spacing.lg, color: colors.inkMuted, fontSize: typeTokens.body }}>
          Continuity Memory keeps your wardrobe and timeline locks in place.
        </div>
      </div>
      <Panel id="composer-card">
        <div data-testid="composer-input" style={{ background: colors.fieldBg, border: `1px solid ${colors.ruleMid}`, borderRadius: radius.control, padding: spacing.md, color: colors.inkSubtle, fontSize: typeTokens.control }}>
          写下第一个想法…
        </div>
      </Panel>
    </div>
  );

  return (
    <PageFrame id="home" title="Home" subtitle="Tools · Draft · Destinations · Finalise">
      <TriggerBar
        items={[
          ["cmdkDialog", "openCmdkBtn", "Command palette"],
          ["pickerDialog", "homePickLibraryBtn", "Pick asset"],
          ["promoteWorkflowDialog", "homePathWorkflowBtn", "Promote workflow"],
        ]}
      />
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="还没有对话"
        emptyBody="写下第一个想法，或从下方入口启动 Quick Post / 新项目。"
        emptyActions={<><ActionButton id="home-empty-start">开始创作</ActionButton><ActionButton id="home-empty-new-thread">新建对话</ActionButton></>}
        skeleton={<SkeletonHome />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
