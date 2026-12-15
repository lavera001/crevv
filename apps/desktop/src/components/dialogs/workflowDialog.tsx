/**
 * workflowDialog.tsx — Create Closed-Loop Workflow（施工图 §3 #14，宽版）
 * 负责：新工作流名称/排期输入、步骤预览与创建按钮。
 * 不负责：真实创建、运行与 bridge；不负责外壳与关闭路径。
 * 存在理由：Workflows 页新建入口复用本 dialog，宽版容纳步骤链预览。
 */
import { spacing } from "../../tokens";
import { MOCK_WORKFLOW } from "../../bridge-contract.draft";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogField, DialogRow, type DialogProps } from "./bits";

export function WorkflowDialog({ onClose }: DialogProps) {
  const workflow = MOCK_WORKFLOW;
  return (
    <Modal id="workflowDialog" title={DIALOG_TITLES.workflowDialog} wide onClose={onClose}>
      <div style={{ display: "grid", gap: spacing.md }}>
        <DialogField id="workflow-new-name" label="Name" value={workflow.name} />
        <DialogField id="workflow-new-schedule" label="Schedule" value={workflow.schedule} />
      </div>
      <div data-testid="workflow-new-steps" style={{ display: "grid", gap: spacing.sm }}>
        {workflow.steps.map((step) => (
          <DialogRow key={step.id} id={`workflow-new-${step.id}`} label={step.kind} value={step.title} />
        ))}
      </div>
      <button type="button" data-testid="workflow-create">Create workflow</button>
    </Modal>
  );
}
