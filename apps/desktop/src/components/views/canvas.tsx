/**
 * canvas.tsx — 施工图 §2.3 的空间画布
 *
 * 负责：点阵舞台、HUD 双 pill、8 个 34px 工具钮、右下 minimap 与节点卡；
 * 空态显式按原型 board.nodes.length === 0 的覆盖卡与四张 starter 呈现。
 * 不负责：真实拖拽/节点写回、bridge、路由与三态机制。
 * 存在理由：画布空态是原型显式分支，错误态不允许渲染可拖拽世界，避免半空
 * 状态下的写回；骨架保留舞台尺寸以免 HUD 抖动。
 */

import { MOCK_CANVAS } from "../../bridge-contract.draft";
import { colors, radius, spacing, type as typeTokens } from "../../tokens";
import { PageStates } from "../ui/PageStates";
import { ActionButton, Block, Chip, PageFrame, TriggerBar, stateFlags, type ViewState } from "./shared";

const ERROR = "画布加载失败：请重试或重启核心";

function StageChrome() {
  return (
    <>
      <div data-testid="canvas-hud" style={{ position: "absolute", top: spacing.md, left: spacing.md, right: spacing.md, display: "flex", justifyContent: "space-between" }}>
        <Chip id="canvas-board-select">{MOCK_CANVAS.boards[0].name}</Chip>
        <Chip>select · snap</Chip>
      </div>
      <div data-testid="canvas-tool-rail" style={{ position: "absolute", top: 72, left: spacing.md, display: "grid", gap: spacing.xs }}>
        {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
          <div key={i} data-testid={`canvas-tool-${i}`} style={{ width: 34, height: 34, borderRadius: radius.small, background: colors.surfaceChrome, border: `1px solid ${colors.hair}` }} />
        ))}
      </div>
      <div data-testid="canvas-minimap" style={{ position: "absolute", right: spacing.md, bottom: spacing.md, width: 168, height: 112, background: colors.surfaceFloat, border: `1px solid ${colors.hair}`, borderRadius: radius.small }} />
    </>
  );
}

function SkeletonCanvas() {
  return (
    <div
      data-testid="canvas-skeleton"
      style={{
        height: 420,
        position: "relative",
        background: colors.canvasDot,
        borderRadius: radius.inner,
        overflow: "hidden",
      }}
    >
      <StageChrome />
      <div style={{ position: "absolute", left: 120, top: 110 }}><Block w={220} h={92} /></div>
      <div style={{ position: "absolute", left: 400, top: 190 }}><Block w={220} h={92} /></div>
    </div>
  );
}

export function CanvasView({ state = "populated" }: { state?: ViewState }) {
  const populated = (
    <div
      data-testid="canvas-stage"
      style={{
        height: 420,
        position: "relative",
        background: colors.canvasDot,
        borderRadius: radius.inner,
        overflow: "hidden",
      }}
    >
      <StageChrome />
      <div data-testid="canvas-node-1" style={{ position: "absolute", left: 120, top: 110, width: 220, padding: spacing.lg, background: colors.surfaceCard, border: `1px solid ${colors.hairStrong}`, borderRadius: radius.inner }}>
        <Chip>Memory</Chip>
        <div style={{ fontSize: typeTokens.label, marginTop: spacing.sm }}>Wardrobe & timeline locks</div>
      </div>
      <div data-testid="canvas-node-2" style={{ position: "absolute", left: 400, top: 190, width: 220, padding: spacing.lg, background: colors.surfaceCard, border: `1px solid ${colors.hairStrong}`, borderRadius: radius.inner }}>
        <Chip>Draft</Chip>
        <div style={{ fontSize: typeTokens.label, marginTop: spacing.sm }}>One-lens morning story</div>
      </div>
    </div>
  );

  return (
    <PageFrame id="canvas" title="Canvas" subtitle="Spatial board · Nodes · Skills">
      <TriggerBar
        items={[
          ["pickerDialog", "canvasDropLibBtn", "Drop asset"],
          ["promoteWorkflowDialog", "canvasPromoteBtn", "Promote workflow"],
        ]}
      />
      <PageStates
        {...stateFlags(state, ERROR)}
        emptyTitle="在画布任意位置双击即可创建节点"
        emptyBody="从空白卡片开始、拖入本地文件，或从下方 starter 生成一组相连节点。"
        emptyActions={
          <>
            {["文案与脚本", "图片帧", "视频镜头", "音频与音乐"].map((label) => (
              <ActionButton key={label} id={`canvas-starter-${label}`}>{label}</ActionButton>
            ))}
          </>
        }
        skeleton={<SkeletonCanvas />}
      >
        {populated}
      </PageStates>
    </PageFrame>
  );
}
