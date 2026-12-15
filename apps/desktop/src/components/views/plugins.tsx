/**
 * plugins.tsx — 施工图 §2.11 的插件市场
 *
 * 负责：五枚分类 seg-tab + 搜索框、4 张插件卡（分类/状态 badge、名称/描述、
 * key 状态、Install/Configure）与筛选/未安装两种空态。
 * 不负责：真实安装、probe 与 bridge、路由与三态机制。
 * 存在理由：插件卡与筛选条共用一份尺寸，搜索无结果与"尚未安装"是两种不同
 * 语义，必须分别呈现而不是混成一张空卡。
 */

import { MOCK_PLUGIN } from "../../bridge-contract.draft";
import { colors, radius, spacing, type as typeTokens } from "../../tokens";
import { PageStates } from "../ui/PageStates";
import { ActionButton, Block, Chip, PageFrame, Panel, TriggerBar, stateFlags, type ViewState } from "./shared";

const ERROR = "插件列表加载失败：请重试或重启核心";
const CATEGORIES = ["All", "CLI", "MCP", "Social", "Storage"];

function SkeletonPlugins() {
  return (
    <div data-testid="plugins-skeleton" style={{ display: "grid", gap: spacing.lg }}>
      <div style={{ display: "flex", gap: spacing.sm }}>
        {CATEGORIES.map((c) => <Block key={c} w={72} h={24} />)}<Block w={160} h={24} />
      </div>
      <div data-testid="plugins-skeleton-grid" style={{ display: "grid", gridTemplateColumns: "repeat(2,1fr)", gap: spacing.md }}>
        {[0, 1, 2, 3].map((i) => (
          <div key={i} data-testid={`plugins-skeleton-card-${i}`} style={{ display: "grid", gap: spacing.sm, background: colors.surfaceCard, borderRadius: radius.card, padding: spacing["4xl"] }}>
            <Block w={80} h={20} /><Block w="70%" h={16} /><Block w="100%" h={14} />
          </div>
        ))}
      </div>
    </div>
  );
}

export function PluginsView({ state = "populated" }: { state?: ViewState }) {
  const plugin = MOCK_PLUGIN;
  const populated = (
    <div style={{ display: "grid", gap: spacing.lg }}>
      <div data-testid="plugins-filters" style={{ display: "flex", flexWrap: "wrap", gap: spacing.sm }}>
        {CATEGORIES.map((c) => <Chip key={c} id={`plugin-cat-${c}`}>{c}</Chip>)}
        <Chip id="plugin-search">Search plugins</Chip>
      </div>
      <div data-testid="pluginsGridBox" style={{ display: "grid", gridTemplateColumns: "repeat(2,1fr)", gap: spacing.md }}>
        {[0, 1, 2, 3].map((i) => (
          <Panel key={i} id={`plugin-card-${i}`}>
            <div style={{ display: "flex", gap: spacing.sm }}>
              <Chip>{CATEGORIES[i]}</Chip><Chip>{i === 0 ? plugin.status : "Available"}</Chip>
            </div>
            <div style={{ fontSize: typeTokens.label }}>{i === 0 ? plugin.name : `Plugin ${i + 1}`}</div>
            <div style={{ color: colors.inkMuted, fontSize: typeTokens.caption }}>Local-first adapter, no download by Crevv.</div>
            <div style={{ color: colors.inkSubtle, fontSize: typeTokens.micro }}>Key · not configured</div>
            <div style={{ display: "flex", gap: spacing.sm }}>
              <Chip id={`plugin-install-${i}`}>Install</Chip><Chip>Configure</Chip>
            </div>
          </Panel>
        ))}
      </div>
    </div>
  );

  return (
    <PageFrame id="plugins" title="Plugins" subtitle="CLI · MCP · Social · Storage">
      <TriggerBar
        items={[["pluginConfigDialog", "configurePlugin", "Configure"]]}
      />
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="没有匹配的插件。"
        emptyBody="还没有安装插件，到分类中挑一个安装。"
        emptyActions={<><ActionButton id="plugin-clear-search">清除搜索</ActionButton><ActionButton id="plugin-browse">浏览分类</ActionButton></>}
        skeleton={<SkeletonPlugins />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
