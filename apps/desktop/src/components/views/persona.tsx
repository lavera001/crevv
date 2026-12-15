/**
 * persona.tsx — 施工图 §2.8 的 Persona 与渠道
 *
 * 负责：persona chips、profile 卡（42px 头像/名称/tagline/三块信息）、四个
 * 渠道分组的 accounts-grid（空组按原型整组不渲染）与渠道空态。
 * 不负责：真实渠道连接与 probe、bridge、路由与三态机制。
 * 存在理由：分组为空即不渲染是原型明确规则，集中实现可避免空组留下无意义
 * 的边框；头像/卡尺寸固定保证渠道就绪后不抖动。
 */

import { MOCK_PERSONA } from "../../bridge-contract.draft";
import { colors, radius, spacing, type as typeTokens } from "../../tokens";
import { PageStates } from "../ui/PageStates";
import { ActionButton, Block, Chip, PageFrame, Panel, TriggerBar, stateFlags, type ViewState } from "./shared";

const ERROR = "Persona 加载失败：请重试或重启核心";
const GROUPS = ["Connected", "Ready to connect", "Coming soon · Global", "Coming soon · Chinese"];

function SkeletonPersona() {
  return (
    <div data-testid="persona-skeleton" style={{ display: "grid", gap: spacing.lg }}>
      <div style={{ display: "flex", gap: spacing.sm }}>{[0, 1, 2].map((i) => <Block key={i} w={90} h={26} />)}</div>
      <div style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: spacing.lg }}>
        <Block w={42} h={42} id="skeleton-avatar" />
        <div style={{ display: "grid", gap: spacing.sm }}><Block w="40%" h={20} /><Block w="60%" h={14} /></div>
      </div>
      {GROUPS.map((g) => (
        <div key={g} data-testid={`persona-skeleton-group-${g}`} style={{ display: "grid", gridTemplateColumns: "repeat(2,1fr)", gap: spacing.md }}>
          <Block w="100%" h={72} /><Block w="100%" h={72} />
        </div>
      ))}
    </div>
  );
}

export function PersonaView({ state = "populated" }: { state?: ViewState }) {
  const persona = MOCK_PERSONA;
  const populated = (
    <div style={{ display: "grid", gap: spacing.lg }}>
      <div data-testid="persona-chips" style={{ display: "flex", gap: spacing.sm }}>
        <Chip id="persona-active">{persona.name}</Chip><Chip>Noir Editor</Chip><Chip>Audio Host</Chip>
        <ActionButton id="persona-new">新建 Persona</ActionButton>
        <ActionButton id="persona-edit">编辑当前 Persona</ActionButton>
      </div>
      <Panel id="persona-profile">
        <div style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: spacing.lg, alignItems: "center" }}>
          <div data-testid="persona-avatar" style={{ width: 42, height: 42, borderRadius: radius.pill, background: colors.accentSoft, color: colors.accent, display: "grid", placeItems: "center" }}>
            {persona.name.charAt(0)}
          </div>
          <div style={{ display: "grid", gap: spacing.xs }}>
            <div style={{ fontSize: typeTokens.sectionTitle }}>{persona.name}</div>
            <div style={{ color: colors.inkMuted, fontSize: typeTokens.caption }}>{persona.voice}</div>
          </div>
        </div>
        <div data-testid="persona-info-blocks" style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: spacing.sm }}>
          {["Audience", "Voice", "Memory rules"].map((label) => (
            <div key={label} style={{ background: colors.surfaceCard, borderRadius: radius.inner, padding: spacing.md }}>
              <div style={{ color: colors.inkSubtle, fontSize: typeTokens.micro }}>{label}</div>
              <div style={{ fontSize: typeTokens.label }}>{label === "Audience" ? persona.audience : persona.lockedRules.length + " locks"}</div>
            </div>
          ))}
        </div>
      </Panel>
      {GROUPS.map((group, gi) => (
        <div key={group} data-testid={`persona-group-${gi}`} style={{ display: "grid", gap: spacing.sm }}>
          <div style={{ fontSize: typeTokens.sectionTitle }}>{group}</div>
          <div className="accounts-grid" data-testid={`persona-accounts-${gi}`} style={{ display: "grid", gridTemplateColumns: "repeat(2,1fr)", gap: spacing.md }}>
            {[0, 1].map((i) => (
              <Panel key={i} id={`persona-account-${gi}-${i}`}>
                <div style={{ display: "flex", alignItems: "center", gap: spacing.sm }}>
                  <span data-testid={`persona-platform-icon-${gi}-${i}`} style={{ width: 18, height: 18, borderRadius: radius.small, background: colors.accentTint12 }} />
                  <span style={{ fontSize: typeTokens.label }}>{group.split(" · ")[0]} channel {i + 1}</span>
                  <Chip>{gi === 0 ? "Connected" : "Available"}</Chip>
                </div>
              </Panel>
            ))}
          </div>
        </div>
      ))}
    </div>
  );

  return (
    <PageFrame id="persona" title="Persona" subtitle="Profile · Channels · Memory locks">
      <TriggerBar
        items={[
          ["personaDialog", "newPersonaBtn", "New persona"],
          ["personaDialog", "editCurrentPersonaBtn", "Edit persona"],
          ["socialAuthDialog", "manageSocial", "Manage channels"],
        ]}
      />
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="还没有 Persona：先新建一个创作人格，再为其连接渠道。"
        emptyBody="该 Persona 还没有连接任何渠道。"
        emptyActions={<><ActionButton id="persona-empty-new">新建 Persona</ActionButton><ActionButton id="persona-empty-connect">前往连接渠道</ActionButton></>}
        skeleton={<SkeletonPersona />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
