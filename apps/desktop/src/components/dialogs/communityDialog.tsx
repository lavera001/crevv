/**
 * communityDialog.tsx — Workflow details（施工图 §3 #9，宽版）
 * 负责：社区工作流详情的步骤列表、stack 徽标与 Remix 按钮。
 * 不负责：真实 Remix/分享与 bridge；不负责外壳与关闭路径。
 * 存在理由：社区卡标题与 Inspect workflow 都打开本 dialog，宽版承载步骤链。
 */
import { spacing } from "../../tokens";
import { MOCK_COMMUNITY_TEMPLATE } from "../../bridge-contract.draft";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogRow, type DialogProps } from "./bits";

export function CommunityDialog({ onClose }: DialogProps) {
  const template = MOCK_COMMUNITY_TEMPLATE;
  return (
    <Modal id="communityDialog" title={DIALOG_TITLES.communityDialog} wide onClose={onClose}>
      <div data-testid="community-detail-steps" style={{ display: "grid", gap: spacing.sm }}>
        {template.steps.map((step, index) => (
          <DialogRow key={step} id={`community-step-${index}`} label={`0${index + 1}`} value={step} />
        ))}
      </div>
      <div data-testid="community-detail-stack">{template.stack.join(" · ")}</div>
      <button type="button" data-testid="community-remix">Remix workflow</button>
    </Modal>
  );
}
