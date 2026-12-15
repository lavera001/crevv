/**
 * studio.tsx — 施工图 §2.4 的创作工作台
 *
 * 负责：五个 mode pills、Format/Layers habit 条、左侧创作舞台（write 8 行
 * textarea / picture 4:3 / video 缩略行 / audio·music 波形）、右侧四段 tab 与
 * 渠道未连接提示，以及三态。
 * 不负责：草稿持久化、发布与 bridge；不负责三态机制、路由与外壳。
 * 存在理由：Studio 的层选择/模式切换高度由原型固定，骨架写死可减少首屏
 * 布局抖动，也让渠道空态有稳定的位置。
 */

import { MOCK_STUDIO } from "../../bridge-contract.draft";
import { colors, fonts, radius, spacing, type as typeTokens } from "../../tokens";
import { PageStates } from "../ui/PageStates";
import { ActionButton, Block, Chip, PageFrame, Panel, TriggerBar, stateFlags, type ViewState } from "./shared";

const ERROR = "工作台草稿加载失败：请重试或重启核心";

const MODES = ["write", "picture", "video", "audio", "music"];
const TABS = ["Layers", "Memory", "Channels", "Checks"];

function SkeletonStudio() {
  return (
    <div data-testid="studio-skeleton" style={{ display: "grid", gap: spacing.lg }}>
      <div style={{ display: "flex", gap: spacing.sm }}>
        {MODES.map((mode) => <Block key={mode} w={80} h={28} />)}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: spacing.xl }}>
        <Block w="100%" h={320} id="skeleton-studio-stage" />
        <Block w="100%" h={320} id="skeleton-studio-tabs" />
      </div>
    </div>
  );
}

export function StudioView({ state = "populated" }: { state?: ViewState }) {
  const studio = MOCK_STUDIO;
  const populated = (
    <div style={{ display: "grid", gap: spacing.lg }}>
      <div data-testid="studio-mode-pills" style={{ display: "flex", gap: spacing.sm }}>
        {MODES.map((mode) => <Chip key={mode} id={`studio-mode-${mode}`}>{mode}</Chip>)}
      </div>
      <div data-testid="studio-habit-bar" style={{ display: "flex", gap: spacing.lg, color: colors.inkMuted, fontSize: typeTokens.label }}>
        <span>Format · {studio.writeScenario}</span>
        <span>Layers · {Object.values(studio.bundleLayers).filter(Boolean).length}</span>
      </div>
      <div data-testid="studio-grid" style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: spacing.xl }}>
        <Panel id="studio-stage">
          <div style={{ fontSize: typeTokens.sectionTitle }}>{studio.title || "Untitled draft"}</div>
          <div
            data-testid="studio-draft-body"
            style={{
              minHeight: 200,
              background: colors.fieldBg,
              border: `1px solid ${colors.ruleMid}`,
              borderRadius: radius.control,
              padding: spacing.lg,
              color: colors.inkUi,
              fontFamily: fonts.ui,
              fontSize: typeTokens.control,
              whiteSpace: "pre-wrap",
            }}
          >
            {studio.body}
          </div>
          <div style={{ display: "flex", gap: spacing.sm }}>
            {studio.hashtags.map((tag) => <Chip key={tag}>{tag}</Chip>)}
          </div>
        </Panel>
        <Panel id="studio-side-panel">
          <div data-testid="studio-seg-tabs" style={{ display: "flex", gap: spacing.sm }}>
            {TABS.map((tab) => <Chip key={tab} id={`studio-tab-${tab}`}>{tab}</Chip>)}
          </div>
          <div style={{ color: colors.inkMuted, fontSize: typeTokens.caption }}>
            连接平台 CLI 或使用自己的 webhook 后，渠道会升为 Ready。
          </div>
          <div data-testid="studio-channels-empty" style={{ color: colors.inkMuted, fontSize: typeTokens.label }}>
            尚未连接渠道
          </div>
        </Panel>
      </div>
    </div>
  );

  return (
    <PageFrame id="studio" title="Studio" subtitle="Write · Picture · Video · Audio · Music">
      <TriggerBar
        items={[
          ["calendarDialog", "studioScheduleBtn", "Schedule"],
          ["pickerDialog", "studioPickPicBtn", "Pick picture"],
          ["promoteWorkflowDialog", "studioPromoteWorkflowBtn", "Promote workflow"],
        ]}
      />
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="这里还没有创作层：选一个模式开始写稿、生成图片或分镜。"
        emptyBody="尚未连接渠道。前往 Persona 连接渠道后即可发布。"
        emptyActions={<ActionButton id="studio-empty-persona">前往 Persona 连接渠道</ActionButton>}
        skeleton={<SkeletonStudio />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
