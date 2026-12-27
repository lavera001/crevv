/**
 * promoteWorkflowDialog.tsx — Freeze & Promote（施工图 §3 #12，宽版；CV-49 D21）
 * 负责：展示三层编译预览（frozen locks / dynamic slots / auto-gate）、有选区时多一个
 * Promote Selection 按钮、整板/选区按 scope 编译 workflow 入列设为 active 并跳
 * Workflows、空板拒绝并 toast。
 * 不负责：真实运行与出网；不负责外壳与关闭路径。
 */
import { useState } from "react";
import { spacing } from "../../tokens";
import type { Workflow, WorkflowStep } from "../../bridge-contract.draft";
import { useAvailableEngines } from "../../lib/engines";
import { findFirstRunnableEngine } from "../../lib/workflowRunner";
import { useWorkbenchData, useWorkbenchDispatch } from "../state/WorkbenchProvider";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogInput, DialogRow, type DialogProps } from "./bits";

/** 原型 compileCanvasToWorkflow：三层编译预览。 */
export function compileCanvasPreview(nodes: Array<{ id: string; title: string; kind: string; version?: string; body: string; locked: boolean; locks?: string[] }>) {
  const frozenLocks = nodes.filter((n) => n.locked || n.kind === "memory").map((n) => `${n.title}: ${n.body.slice(0, 48)}`);
  const dynamicSlots = nodes.filter((n) => !n.locked && n.kind !== "memory").map((n) => `${n.title} (${n.version || "v1"})`);
  const autoGate = "User approval before Distribute";
  return { frozenLocks, dynamicSlots, autoGate };
}

export function PromoteWorkflowDialog({ onClose }: DialogProps) {
  const data = useWorkbenchData();
  const dispatch = useWorkbenchDispatch();
  const { engines } = useAvailableEngines();
  const board = data.canvas.boards.find((b) => b.id === data.canvas.activeBoardId) ?? data.canvas.boards[0];
  const selectedIds = board?.selectedNodeIds ?? [];
  // H10-1（原型 :4706）：默认名 `${board.name.replace(" Board","")} · Closed Loop`。
  const [name, setName] = useState(board ? `${board.name.replace(" Board", "")} · Closed Loop` : "");

  const nodes = board?.nodes ?? [];
  const scopedNodes = selectedIds.length
    ? nodes.filter((n) => selectedIds.includes(n.id))
    : nodes;
  const preview = compileCanvasPreview(scopedNodes);

  const promote = (scope: "board" | "selection") => {
    if (!board || !nodes.length) {
      dispatch({ type: "ui/toast", text: "Add at least one node before promoting" });
      return;
    }
    const finalName = name.trim() || `${board.name.replace(" Board", "")} · Closed Loop`;
    const defaultCraftProvider = findFirstRunnableEngine(engines)?.engine_id ?? "";
    const steps: WorkflowStep[] = [
      { id: "cs-1", kind: "collect", title: "Collect topic", tool: "Local step", provider: "", detail: "Use selected topic or step detail", enabled: true },
      ...scopedNodes.map((node, idx) => {
        const isCheck = node.kind === "compliance";
        return {
          id: `cs-n-${idx}`,
          kind: isCheck ? "check" : "craft",
          title: `${node.title} (${node.version || "v1"})`,
          tool: isCheck ? "Local step" : "Draft engine",
          provider: isCheck ? "" : defaultCraftProvider,
          detail: (node.locks ?? []).join(", ") || node.body.slice(0, 64),
          enabled: true,
        };
      }),
      { id: "cs-pub", kind: "publish", title: "Distribute", tool: "Bluesky confirmation", provider: "", detail: "Creates a pending confirmation before publishing", enabled: true },
      { id: "cs-ev", kind: "evolve", title: "Record run summary", tool: "Local step", provider: "", detail: "Record draft reference and publish status", enabled: true },
    ];
    const workflow: Workflow = {
      id: `wf-${Date.now()}`,
      name: finalName,
      schedule: "Manual",
      paused: false,
      autoApprove: false,
      platforms: [...data.studio.selectedPlatforms],
      sourceBoardId: board.id,
      frozenRules: preview.frozenLocks.length ? preview.frozenLocks : ["Canvas Craft Baseline"],
      awaitingApproval: false,
      lastRun: "Never",
      steps,
    };
    dispatch({ type: "workflow/promoteCanvas", workflow, sourceBoardId: board.id, scope });
    dispatch({ type: "nav/set", nav: "workflows" });
    dispatch({ type: "ui/toast", text: `Promoted "${finalName}" to Workflows` });
    onClose();
  };

  return (
    <Modal id="promoteWorkflowDialog" title={DIALOG_TITLES.promoteWorkflowDialog} wide onClose={onClose}>
      <div style={{ display: "grid", gap: spacing.md }}>
        <DialogInput id="promote-wf-name" label="Workflow name" value={name} onChange={setName} />
        <div data-testid="promote-rules" style={{ display: "grid", gap: spacing.sm }}>
          <div style={{ fontSize: 12, color: "var(--ink-muted)" }}>Frozen locks</div>
          {preview.frozenLocks.length ? (
            preview.frozenLocks.map((rule, i) => (
              <DialogRow key={i} id={`promote-rule-${i}`} label="Frozen" value={rule} />
            ))
          ) : (
            <div data-testid="promote-rules-empty">No frozen locks — baseline applies</div>
          )}
        </div>
        <div data-testid="promote-steps" style={{ display: "grid", gap: spacing.sm }}>
          <div style={{ fontSize: 12, color: "var(--ink-muted)" }}>Dynamic slots</div>
          {preview.dynamicSlots.map((slot, i) => (
            <DialogRow key={i} id={`promote-step-${i}`} label="Slot" value={slot} />
          ))}
        </div>
        <div data-testid="promote-auto-gate" style={{ fontSize: 13 }}>
          Auto-gate: {preview.autoGate}
        </div>
      </div>
      <div style={{ display: "flex", justifyContent: "flex-end", flexWrap: "wrap", gap: spacing.sm, marginTop: spacing.lg }}>
        {/* H10-1：显式 Cancel 按钮，关闭且不新增 workflow。 */}
        <button
          type="button"
          className="pill-btn pill-outline pill-sm"
          data-testid="promote-cancel"
          onClick={onClose}
        >
          Cancel
        </button>
        {selectedIds.length ? (
          <button
            type="button"
            className="pill-btn pill-sky pill-sm"
            data-testid="promote-selection"
            onClick={() => promote("selection")}
          >
            Promote Selection ({selectedIds.length})
          </button>
        ) : null}
        <button
          type="button"
          className="pill-btn pill-dark pill-sm"
          data-testid="promote-submit"
          onClick={() => promote("board")}
        >
          Freeze &amp; promote whole board
        </button>
      </div>
    </Modal>
  );
}
