/**
 * settings.tsx — 施工图 §2.12 的设置页
 *
 * 负责：230px 左导航（返回 + 8 section）+ 右侧两列表单行与保存按钮的骨架，
 * 并按 section 呈现分区空态（models/memory/mcp/media/instructions）。
 * 不负责：真实配置保存、probe、bridge、路由与三态机制。
 * 存在理由：原型切 section 只换右卡、左导航不重绘，所以左导航在本组件顶层
 * 固定；空态按分区出现而不是整页切换。
 */

import { MOCK_MEDIA_ENGINES, MOCK_SETTINGS } from "../../bridge-contract.draft";
import { colors, layout, radius, spacing, type as typeTokens } from "../../tokens";
import { PageStates } from "../ui/PageStates";
import { ActionButton, Block, Chip, PageFrame, Panel, stateFlags, type ViewState } from "./shared";

const ERROR = "设置读取失败：请确认 crevv-core 正在运行";
const SECTIONS = ["models", "memory", "mcp", "media", "instructions", "privacy", "about", "backup"];

function SkeletonSettings() {
  return (
    <div data-testid="settings-skeleton" style={{ display: "grid", gridTemplateColumns: `${layout.settingsNavWidth} 1fr`, gap: spacing.xl }}>
      <div style={{ display: "grid", gap: spacing.sm }}>
        {SECTIONS.map((s) => <Block key={s} w="100%" h={30} id={`settings-skeleton-nav-${s}`} />)}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(2,1fr)", gap: spacing.md }}>
        {[0, 1, 2, 3, 4, 5].map((i) => <Block key={i} w="100%" h={58} id={`settings-skeleton-row-${i}`} />)}
      </div>
    </div>
  );
}

export function SettingsView({ state = "populated" }: { state?: ViewState }) {
  const settings = MOCK_SETTINGS;
  const populated = (
    <div data-testid="settings-shell" style={{ display: "grid", gridTemplateColumns: `${layout.settingsNavWidth} 1fr`, gap: spacing.xl }}>
      <div data-testid="settings-nav-pane" style={{ display: "grid", gap: spacing.sm, alignContent: "start" }}>
        {SECTIONS.map((section, i) => (
          <div key={section} data-testid={`settings-nav-${section}`} style={{ padding: spacing.sm, borderRadius: radius.small, background: i === 0 ? colors.accentTint06 : colors.surfaceCard, fontSize: typeTokens.label }}>
            {section}
          </div>
        ))}
      </div>
      <Panel id="settings-content-card">
        <div style={{ fontSize: typeTokens.sectionTitle }}>Models</div>
        <div data-testid="settings-form" style={{ display: "grid", gridTemplateColumns: "repeat(2,1fr)", gap: spacing.md }}>
          {[
            ["Language", settings.general.language],
            ["Default mode", settings.general.defaultMode],
            ["Timezone", settings.general.timezone],
            ["Date format", settings.general.dateFormat],
            ["Picture engine", MOCK_MEDIA_ENGINES.picture || "not set"],
            ["Music engine", MOCK_MEDIA_ENGINES.music || "not set"],
          ].map(([label, value]) => (
            <div key={label} data-testid={`settings-row-${label}`} style={{ display: "grid", gap: spacing.xs }}>
              <label style={{ color: colors.inkMuted, fontSize: typeTokens.label }}>{label}</label>
              <div style={{ background: colors.fieldBg, border: `1px solid ${colors.ruleMid}`, borderRadius: radius.control, padding: spacing.md, color: colors.inkUi, fontSize: typeTokens.control }}>
                {value}
              </div>
            </div>
          ))}
        </div>
        <div style={{ display: "flex", gap: spacing.sm }}>
          <Chip id="settings-mcp-count">{settings.mcpServers.length} MCP</Chip>
          <Chip>privacyLocalFirst: {String(settings.privacyLocalFirst)}</Chip>
        </div>
        <ActionButton id="settings-save">保存设置</ActionButton>
      </Panel>
    </div>
  );

  return (
    <PageFrame id="settings" title="Settings" subtitle="Models · Memory · MCP · Media · Instructions">
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="这里还没有记录"
        emptyBody="可用 CLI / 已存 key / MCP / media provider / instructions 均可在此添加。"
        emptyActions={
          <>
            <ActionButton id="settings-add-mcp">Add MCP</ActionButton>
            <ActionButton id="settings-connect-cli">Connect platform CLI</ActionButton>
            <ActionButton id="settings-save-key">Save key</ActionButton>
          </>
        }
        skeleton={<SkeletonSettings />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
