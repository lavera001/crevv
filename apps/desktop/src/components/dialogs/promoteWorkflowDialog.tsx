/**
 * promoteWorkflowDialog.tsx — Freeze & Promote（施工图 §3 #12，宽版）
 * 负责：冻结规则清单、待提升步骤预览与 Promote 按钮。
 * 不负责：真实提升写回、工作流运行与 bridge；不负责外壳与关闭路径。
 * 存在理由：Canvas/Project/Home/Studio 四处入口共用本 dialog，规则与步骤预览固定。
 */
import { spacing } from "../../tokens";
import { MOCK_WORKFLOW } from "../../bridge-contract.draft";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogRow, type DialogProps } from "./bits";

export function PromoteWorkflowDialog({ onClose }: DialogProps) {
  const workflow = MOCK_WORKFLOW;
  return (
    <Modal id="promoteWorkflowDialog" title={DIALOG_TITLES.promoteWorkflowDialog} wide onClose={onClose}>
      <div data-testid="promote-rules" style={{ display: "grid", gap: spacing.sm }}>
        {workflow.frozenRules.map((rule) => (
          <DialogRow key={rule} id={`promote-rule-${rule}`} label="Frozen" value={rule} />
        ))}
      </div>
      <div data-testid="promote-steps" style={{ display: "grid", gap: spacing.sm }}>
        {workflow.steps.map((step) => (
          <DialogRow key={step.id} id={`promote-step-${step.id}`} label={step.kind} value={step.title} />
        ))}
      </div>
      <button type="button" data-testid="promote-submit">Freeze & promote</button>
    </Modal>
  );
}
