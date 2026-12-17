/**
 * workflowDialog.tsx — Create Closed-Loop Workflow（施工图 §3 #14，宽版；CV-49 D28–D29）
 * 负责：Name / Cadence Schedule 受控输入，Create 生成原型 s1–s5 五步模板
 * workflow（默认 platforms、name 空回落、置顶并设 active）。
 * 不负责：真实运行与出网；不负责外壳与关闭路径。
 */
import { useState } from "react";
import { spacing } from "../../tokens";
import type { Workflow, WorkflowStep } from "../../bridge-contract.draft";
import { useWorkbenchData, useWorkbenchDispatch } from "../state/WorkbenchProvider";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogInput, DialogRow, type DialogProps } from "./bits";

/** 原型 #createWorkflowBtn 的 s1–s5 模板步骤。 */
export const WORKFLOW_TEMPLATE_STEPS: WorkflowStep[] = [
  { id: "s1", kind: "collect", title: "Collect Signals", tool: "Signal MCP", provider: "mcp-2", detail: "Gather fresh topics", enabled: true },
  { id: "s2", kind: "craft", title: "Draft & Visuals", tool: "Crevv Studio", provider: "cli-claude", detail: "Optional stage — build the bundle", enabled: true },
  { id: "s3", kind: "check", title: "Claim Checks", tool: "Claims Lint", provider: "cli-xhs-lint", detail: "Optional lint before distribute", enabled: true },
  { id: "s4", kind: "approval", title: "User approval before Distribute", tool: "You", provider: "you", detail: "Required — nothing is sent without it", enabled: true },
  { id: "s5", kind: "publish", title: "Distribute", tool: "Your platform CLI", provider: "pcli-x", detail: "Hand off after you approve", enabled: true },
];

export function WorkflowDialog({ onClose }: DialogProps) {
  const data = useWorkbenchData();
  const dispatch = useWorkbenchDispatch();
  const [name, setName] = useState("");
  const [schedule, setSchedule] = useState("Weekly");

  const create = () => {
    const finalName = name.trim() || "Custom Creator Loop";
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
      steps: WORKFLOW_TEMPLATE_STEPS.map((step) => ({ ...step })),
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
      <button
        type="button"
        data-testid="workflow-create"
        onClick={create}
        style={{
          marginTop: spacing.lg,
          border: "none",
          borderRadius: 6,
          padding: `${spacing.sm} ${spacing.lg}`,
          background: "var(--accent)",
          color: "#050505",
          cursor: "pointer",
        }}
      >
        Create Closed-Loop Workflow
      </button>
      <button type="button" data-testid="workflow-nav" hidden onClick={() => dispatch({ type: "nav/set", nav: "workflows" })} />
      {/* 数据来源：当前 store 有 {data.workflows.length} 条 workflow。 */}
      <span hidden data-testid="workflow-count">{data.workflows.length}</span>
    </Modal>
  );
}
