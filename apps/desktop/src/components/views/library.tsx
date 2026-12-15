/**
 * library.tsx — 施工图 §2.5 的素材库
 *
 * 负责：assets/setups 两枚 tab、分类 chips 与搜索/筛选工具条、6 张 16:10
 * 素材卡网格及三种空态（无素材 / 筛选无结果 / setups 无内容）。
 * 不负责：文件导入与真实素材读写、bridge、路由与三态机制。
 * 存在理由：素材卡与筛选条是 Studio/Canvas/Calendar 的公共选择器来源，
 * 骨架尺寸固定可避免筛选切换时整页跳动。
 */

import { MOCK_LIBRARY_ASSET, MOCK_WORKFLOW } from "../../bridge-contract.draft";
import { colors, radius, spacing, type as typeTokens } from "../../tokens";
import { PageStates } from "../ui/PageStates";
import { ActionButton, Block, Chip, PageFrame, Panel, TriggerBar, stateFlags, type ViewState } from "./shared";

const ERROR = "素材库加载失败：请重试或重启核心";
const CATEGORIES = ["All", "Write", "Picture", "Video", "Audio", "Music"];

function SkeletonLibrary() {
  return (
    <div data-testid="library-skeleton" style={{ display: "grid", gap: spacing.lg }}>
      <div style={{ display: "flex", gap: spacing.sm }}>
        <Block w={120} h={28} /><Block w={120} h={28} />
      </div>
      <div style={{ display: "flex", gap: spacing.sm }}>
        {CATEGORIES.map((c) => <Block key={c} w={70} h={22} />)}
        <Block w={180} h={22} />
      </div>
      <div data-testid="library-skeleton-grid" style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: spacing.md }}>
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <div key={i} data-testid={`library-skeleton-card-${i}`} style={{ display: "grid", gap: spacing.sm }}>
            <div style={{ aspectRatio: "16 / 10", background: colors.mediaEmpty, borderRadius: radius.inner }} />
            <Block w="70%" h={14} />
          </div>
        ))}
      </div>
    </div>
  );
}

export function LibraryView({ state = "populated" }: { state?: ViewState }) {
  const asset = MOCK_LIBRARY_ASSET;
  const populated = (
    <div style={{ display: "grid", gap: spacing.lg }}>
      <div data-testid="lib-mode-card" style={{ display: "flex", gap: spacing.sm }}>
        <Chip id="lib-tab-assets">Assets</Chip><Chip id="lib-tab-setups">Setups</Chip>
      </div>
      <div data-testid="lib-toolbar" style={{ display: "flex", flexWrap: "wrap", gap: spacing.sm }}>
        {CATEGORIES.map((c) => <Chip key={c}>{c}</Chip>)}
        <Chip id="lib-search">Search</Chip><Chip>Project · all</Chip><Chip>Sort · recent</Chip><Chip>Grid / List</Chip>
      </div>
      <div data-testid="lib-hint-row" style={{ color: colors.inkSubtle, fontSize: typeTokens.micro }}>
        {MOCK_WORKFLOW.steps.length} workflow steps · local-first
      </div>
      <div data-testid="libCardsGrid" style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: spacing.md }}>
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <Panel key={i} id={`lib-card-${i}`}>
            <div
              data-testid={`lib-media-${i}`}
              style={{ aspectRatio: "16 / 10", background: colors.mediaEmpty, borderRadius: radius.inner, border: `1px solid ${colors.hair}` }}
            />
            <div style={{ fontSize: typeTokens.label }}>{i === 0 ? asset.title : `Asset ${i + 1}`}</div>
            <div style={{ display: "flex", gap: spacing.xs }}>
              <Chip>{i === 0 ? asset.type : "picture"}</Chip><Chip>Inspect</Chip>
            </div>
          </Panel>
        ))}
      </div>
    </div>
  );

  return (
    <PageFrame id="library" title="Library" subtitle="Assets · Workflows · Adapters">
      <TriggerBar
        items={[
          ["assetDialog", "libNewAssetBtn", "New asset"],
          ["assetDetailDialog", "inspectAsset", "Inspect"],
          ["calendarDialog", "libSchedule", "Schedule"],
        ]}
      />
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="素材库还是空的，上传文件或新建素材即可开始。"
        emptyBody="当前筛选下没有匹配素材。"
        emptyActions={<><ActionButton id="lib-empty-new">新建素材</ActionButton><ActionButton id="lib-reset-filters">清除筛选</ActionButton></>}
        skeleton={<SkeletonLibrary />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
