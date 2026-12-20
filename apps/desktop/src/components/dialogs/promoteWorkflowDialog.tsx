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
    const steps: WorkflowStep[] = [
      { id: "cs-1", kind: "collect", title: "Collect Fresh Persona Signals", tool: "News Signal MCP", provider: "mcp-2", detail: "Inject next topic into dynamic input slots", enabled: true },
      ...scopedNodes.map((node, idx) => ({
        id: `cs-n-${idx}`,
        kind: node.kind === "compliance" ? "check" : "craft",
        title: `${node.title} (${node.version || "v1"})`,
        tool: node.kind === "memory" ? "Memory Lock" : "cli-crevv",
        provider: "cli-crevv",
        detail: (node.locks ?? []).join(", ") || node.body.slice(0, 64),
        enabled: true,
      })),
      { id: "cs-pub", kind: "publish", title: "Adapt & Dispatch Multi-Platform", tool: "Social Publisher", provider: "pcli-x", detail: "Auto-split X threads & safe crop carousels", enabled: true },
      { id: "cs-ev", kind: "evolve", title: "Collect 48h Saves & Update Memory", tool: "Analytics Evolve", provider: "key-3", detail: "Write winning patterns back to Memory Bible", enabled: true },
    ];
    const workflow: Workflow = {
      id: `wf-${Date.now()}`,
      name: finalName,
      schedule: "Weekly · Auto Cadence",
      paused: false,
      autoApprove: false,
      platforms: [...data.studio.selectedPlatforms],
      sourceBoardId: board.id,
      frozenRules: preview.frozenLocks.length ? preview.frozenLocks : ["Canvas Craft Baseline"],
      awaitingApproval: false,
      lastRun: "Promoted from Canvas",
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
      <div style={{ display: "flex", gap: spacing.sm, marginTop: spacing.lg }}>
        <button
          type="button"
          data-testid="promote-submit"
          onClick={() => promote("board")}
          style={{ border: "none", borderRadius: 6, padding: `${spacing.sm} ${spacing.lg}`, background: "var(--accent)", color: "#050505", cursor: "pointer" }}
        >
          Freeze &amp; promote whole board
        </button>
        {selectedIds.length ? (
          <button
            type="button"
            data-testid="promote-selection"
            onClick={() => promote("selection")}
            style={{ border: "1px solid var(--accent)", borderRadius: 6, padding: `${spacing.sm} ${spacing.lg}`, background: "transparent", color: "var(--ink-ui)", cursor: "pointer" }}
          >
            Promote Selection ({selectedIds.length})
          </button>
        ) : null}
        {/* H10-1：显式 Cancel 按钮，关闭且不新增 workflow。 */}
        <button
          type="button"
          data-testid="promote-cancel"
          onClick={onClose}
          style={{ border: "1px solid var(--rule-mid)", borderRadius: 6, padding: `${spacing.sm} ${spacing.lg}`, background: "transparent", color: "var(--ink-ui)", cursor: "pointer" }}
        >
          Cancel
        </button>
      </div>
    </Modal>
  );
}
