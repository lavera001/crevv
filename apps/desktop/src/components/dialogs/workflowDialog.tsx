/**
 * workflowDialog.tsx — Create Closed-Loop Workflow（施工图 §3 #14，宽版；CV-49 D28–D29）
 * 负责：Name / Cadence Schedule 受控输入，Create 生成原型 s1–s5 五步模板
 * workflow（默认 platforms、name 空回落、置顶并设 active）。
 * 不负责：真实运行与出网；不负责外壳与关闭路径。
 */
import { useState } from "react";
import { spacing } from "../../tokens";
import type { Workflow, WorkflowStep } from "../../bridge-contract.draft";
import { useAvailableEngines } from "../../lib/engines";
import { findFirstRunnableEngine } from "../../lib/workflowRunner";
import { useWorkbenchData, useWorkbenchDispatch, useWorkbenchUi } from "../state/WorkbenchProvider";
import { navigateWithStore } from "../navigate";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogInput, DialogRow, type DialogProps } from "./bits";

/** Template steps s1–s5 (no mock CLI IDs and no media-generation claim). */
export const WORKFLOW_TEMPLATE_STEPS: WorkflowStep[] = [
  { id: "s1", kind: "collect", title: "Collect Signals", tool: "Local step", provider: "", detail: "Use selected topic or step detail", enabled: true },
  { id: "s2", kind: "craft", title: "Draft", tool: "Draft engine", provider: "", detail: "Optional stage — generate text draft", enabled: true },
  { id: "s3", kind: "check", title: "Claim Checks", tool: "Local step", provider: "", detail: "Check draft text before distribute", enabled: true },
  { id: "s4", kind: "approval", title: "User approval before Distribute", tool: "You", provider: "you", detail: "Required — nothing is sent without it", enabled: true },
  { id: "s5", kind: "publish", title: "Distribute", tool: "Bluesky confirmation", provider: "", detail: "Creates a pending confirmation before publishing", enabled: true },
];

export function WorkflowDialog({ onClose, payload }: DialogProps) {
  const data = useWorkbenchData();
  const dispatch = useWorkbenchDispatch();
  const ui = useWorkbenchUi();
  const { engines } = useAvailableEngines();
  const [name, setName] = useState("");
  const [schedule, setSchedule] = useState("Weekly");

  const deleteId = (payload?.deleteId ?? ui.dialogPayload?.deleteId) as string | undefined;
  const deleteTarget = deleteId ? data.workflows.find((w) => w.id === deleteId) : undefined;

  if (deleteId) {
    const confirmDelete = () => {
      const fallbackId = data.workflows.find((w) => w.id !== deleteId)?.id ?? "";
      dispatch({ type: "workflow/delete", workflowId: deleteId, fallbackId });
      dispatch({ type: "ui/toast", text: `Deleted workflow "${deleteTarget?.name ?? deleteId}"` });
      onClose();
    };
    return (
      <Modal id="workflowDialog" title="Delete Workflow" onClose={onClose}>
        <div style={{ display: "grid", gap: spacing.md }}>
          <p style={{ margin: 0, fontSize: 13.5, color: "var(--ink-ui)", lineHeight: 1.5 }}>
            Delete <strong>{deleteTarget?.name ?? "this workflow"}</strong>?
            {data.workflows.length <= 1
              ? " This is your last workflow — you can create a new one anytime."
              : " This removes it from your workspace list."}
          </p>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: spacing.sm, marginTop: spacing.sm }}>
            <button type="button" className="pill-btn pill-light pill-sm" data-testid="workflow-cancel-delete" onClick={onClose}>
              Cancel
            </button>
            <button type="button" className="pill-btn pill-danger pill-sm" data-testid="workflow-confirm-delete" onClick={confirmDelete}>
              Delete workflow
            </button>
          </div>
        </div>
      </Modal>
    );
  }

  const create = () => {
    const finalName = name.trim() || "Custom Creator Loop";
    const defaultCraftProvider = findFirstRunnableEngine(engines)?.engine_id ?? "";
    const workflow: Workflow = {
      id: `wf-${Date.now()}`,
      name: finalName,
      schedule: schedule.trim() || "Weekly",
      paused: false,
      autoApprove: false,
      platforms: ["instagram", "x"],
      sourceBoardId: "",
      frozenRules: ["Persona Memory"],
      awaitingApproval: false,
      lastRun: "Never",
      steps: WORKFLOW_TEMPLATE_STEPS.map((step) => ({
        ...step,
        provider: step.kind === "craft" ? defaultCraftProvider : step.provider,
      })),
    };
    dispatch({ type: "workflow/create", workflow });
    dispatch({ type: "ui/toast", text: `Created "${finalName}"` });
    onClose();
  };

  return (
    <Modal id="workflowDialog" title={DIALOG_TITLES.workflowDialog} wide onClose={onClose}>
      <div style={{ display: "grid", gap: spacing.md }}>
        <DialogInput id="workflow-new-name" label="Name" value={name} onChange={setName} placeholder="Custom Creator Loop" />
        <DialogInput id="workflow-new-schedule" label="Cadence Schedule" value={schedule} onChange={setSchedule} />
      </div>
      <div data-testid="workflow-new-steps" style={{ display: "grid", gap: spacing.sm, marginTop: spacing.md }}>
        {WORKFLOW_TEMPLATE_STEPS.map((step) => (
          <DialogRow key={step.id} id={`workflow-new-${step.id}`} label={step.kind} value={step.title} />
        ))}
      </div>
      <div data-testid="workflow-new-platforms" style={{ marginTop: spacing.md, fontSize: 12, color: "var(--ink-muted)" }}>
        Default targets: instagram · x
      </div>
      <div style={{ display: "flex", justifyContent: "flex-end", marginTop: spacing.lg }}>
        <button
          type="button"
          className="pill-btn pill-dark pill-sm"
          data-testid="workflow-create"
          onClick={create}
        >
          Create Closed-Loop Workflow
        </button>
      </div>
      <button type="button" data-testid="workflow-nav" hidden onClick={() => navigateWithStore(dispatch, "workflows")} />
      {/* 数据来源：当前 store 有 {data.workflows.length} 条 workflow。 */}
      <span hidden data-testid="workflow-count">{data.workflows.length}</span>
    </Modal>
  );
}
