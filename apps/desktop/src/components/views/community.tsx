/**
 * community.tsx — 施工图 §2.10 的社区工作流市场
 *
 * 负责：筛选卡（6 分类 chip + 搜索/排序/Saved/Share）、6 张 16:10 thumb 卡
 * （类型/steps badge、标题、作者、stack chips、Inspect/Remix）与筛选空态。
 * 不负责：真实社区请求、Remix 写入、bridge、路由与三态机制。
 * 存在理由：社区列表的卡片尺寸与筛选条固定，筛选无结果时才切空态，避免
 * 与"网络失败"混为一谈。
 */

import { MOCK_COMMUNITY_TEMPLATE } from "../../bridge-contract.draft";
import { colors, radius, spacing, type as typeTokens } from "../../tokens";
import { PageStates } from "../ui/PageStates";
import { ActionButton, Block, Chip, PageFrame, Panel, TriggerBar, stateFlags, type ViewState } from "./shared";

const ERROR = "社区列表加载失败：请重试或重启核心";
const CATEGORIES = ["All", "Write", "Picture", "Video", "Audio", "Music"];

function SkeletonCommunity() {
  return (
    <div data-testid="community-skeleton" style={{ display: "grid", gap: spacing.lg }}>
      <div style={{ display: "flex", gap: spacing.sm }}>
        {CATEGORIES.map((c) => <Block key={c} w={64} h={22} />)}<Block w={140} h={22} />
      </div>
      <div data-testid="community-skeleton-grid" style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: spacing.md }}>
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <div key={i} data-testid={`community-skeleton-card-${i}`} style={{ display: "grid", gap: spacing.sm }}>
            <div style={{ aspectRatio: "16 / 10", background: colors.mediaEmpty, borderRadius: radius.inner }} />
            <Block w="75%" h={14} />
          </div>
        ))}
      </div>
    </div>
  );
}

export function CommunityView({ state = "populated" }: { state?: ViewState }) {
  const template = MOCK_COMMUNITY_TEMPLATE;
  const populated = (
    <div style={{ display: "grid", gap: spacing.lg }}>
      <div data-testid="community-filters" style={{ display: "flex", flexWrap: "wrap", gap: spacing.sm }}>
        {CATEGORIES.map((c) => <Chip key={c}>{c}</Chip>)}
        <Chip id="community-search">Search</Chip><Chip>Sort</Chip><Chip>Saved</Chip><Chip>Share</Chip>
      </div>
      <div data-testid="comCardsGrid" style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: spacing.md }}>
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <Panel key={i} id={`com-card-${i}`}>
            <div
              data-testid={`com-thumb-${i}`}
              style={{ aspectRatio: "16 / 10", background: colors.mediaEmpty, borderRadius: radius.inner, border: `1px solid ${colors.hair}` }}
            />
            <div style={{ display: "flex", gap: spacing.xs }}>
              <Chip>{i === 0 ? template.type : "write"}</Chip><Chip>{template.steps.length} steps</Chip>
            </div>
            <div style={{ fontSize: typeTokens.label }}>{i === 0 ? template.title : `Community loop ${i + 1}`}</div>
            <div style={{ color: colors.inkMuted, fontSize: typeTokens.micro }}>{template.author}</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: spacing.xs }}>
              {template.stack.map((tool) => <Chip key={tool}>{tool}</Chip>)}
            </div>
            <div style={{ display: "flex", gap: spacing.sm }}>
              <Chip id={`com-inspect-${i}`}>Inspect</Chip><Chip>Remix</Chip>
            </div>
          </Panel>
        ))}
      </div>
    </div>
  );

  return (
    <PageFrame id="community" title="Community" subtitle="Shared workflows · Remix · Publish">
      <TriggerBar
        items={[["communityDialog", "openCommunityDetail", "Workflow details"]]}
      />
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="当前筛选下没有匹配的社区工作流。"
        emptyBody="清除分类/搜索/Saved 筛选后再试。"
        emptyActions={<ActionButton id="com-reset-filters">清除筛选</ActionButton>}
        skeleton={<SkeletonCommunity />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
