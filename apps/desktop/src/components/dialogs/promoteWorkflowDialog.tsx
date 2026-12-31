/**
 * promoteWorkflowDialog.tsx — Freeze & Promote dialog.
 * Compiles selected nodes or the whole board into a workflow while keeping
 * memory and locked nodes in frozenRules only, preserving node target forms,
 * source node/board lineage, and in-set DAG wire dependencies.
 */
import { useState } from "react";
import { spacing } from "../../tokens";
import { useAvailableEngines } from "../../lib/engines";
import {
  effectiveNodeForm,
  formLabel,
  isMediaForm,
} from "../../lib/draftMedia";
import { findFirstRunnableEngine } from "../../lib/workflowRunner";
import { useWorkbenchData, useWorkbenchDispatch } from "../state/WorkbenchProvider";
import type { CanvasNodeWithDraft, WorkflowStepWithMedia, WorkflowWithRun } from "../state/types";
import { navigateWithStore } from "../navigate";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogInput, DialogRow, type DialogProps } from "./bits";

/** Three-layer compilation preview matching the actual promote compiler. */
export function compileCanvasPreview(
  nodes: Array<{
    id: string;
    title: string;
    kind: string;
    version?: string;
    body: string;
    locked: boolean;
    locks?: string[];
    targetForm?: "text" | "image" | "video" | "audio" | "music";
  }>,
  wires: Array<{ from: string; to: string }> = [],
) {
  const frozenLocks = nodes
    .filter((n) => n.locked || n.kind === "memory")
    .map((n) => `${n.title}: ${n.body.slice(0, 48)}`);
  const dynamicNodes = nodes.filter((n) => !n.locked && n.kind !== "memory");
  const dynamicSlots = dynamicNodes.map((n) => {
    const label = n.kind === "compliance" ? formLabel("check") : formLabel(effectiveNodeForm(n));
    return `${n.title} (${n.version || "v1"}) · ${label}`;
  });
  const idSet = new Set(nodes.map((n) => n.id));
  const ignoredWireCount = wires.filter((w) => idSet.has(w.from) !== idSet.has(w.to)).length;
  const autoGate = "User approval before Distribute";
  return { frozenLocks, dynamicSlots, autoGate, ignoredWireCount };
}

export function PromoteWorkflowDialog({ onClose, payload }: DialogProps) {
  const data = useWorkbenchData();
  const dispatch = useWorkbenchDispatch();
  const { engines } = useAvailableEngines();
  const requestedBoardId = typeof payload?.boardId === "string" ? payload.boardId : undefined;
  const board =
    (requestedBoardId ? data.canvas.boards.find((b) => b.id === requestedBoardId) : undefined) ??
    data.canvas.boards.find((b) => b.id === data.canvas.activeBoardId) ??
    data.canvas.boards[0];
  const selectedIds = board?.selectedNodeIds ?? [];
  const [name, setName] = useState(board ? `${board.name.replace(" Board", "")} · Closed Loop` : "");

  const nodes = (board?.nodes ?? []) as CanvasNodeWithDraft[];
  const wires = board?.wires ?? [];
  const selectedNodes = selectedIds.length
    ? nodes.filter((n) => selectedIds.includes(n.id))
    : [];
  const hasSelection = selectedIds.length > 0;
  const previewNodes = hasSelection ? selectedNodes : nodes;
  const preview = compileCanvasPreview(previewNodes, wires);

  const promote = (scope: "board" | "selection") => {
    if (!board || !nodes.length) {
      dispatch({ type: "ui/toast", text: "Add at least one node before promoting" });
      return;
    }
    const scopedNodes =
      scope === "selection"
        ? nodes.filter((n) => selectedIds.includes(n.id))
        : nodes;

    if (scope === "selection" && scopedNodes.length === 0) {
      dispatch({ type: "ui/toast", text: "Selection is empty or stale. Select nodes again before promoting." });
      return;
    }

    const compiled = compileCanvasPreview(scopedNodes, wires);
    const executableNodes = scopedNodes.filter((n) => !n.locked && n.kind !== "memory");
    const nodeIdToStepId = new Map<string, string>();
    executableNodes.forEach((node, idx) => {
      nodeIdToStepId.set(node.id, `cs-n-${idx}`);
    });
    const mediaConfigs = data.settings.mediaConfigs ?? {};
    const defaultCraftProvider = findFirstRunnableEngine(engines)?.engine_id ?? "";
    const pickMediaProvider = (form: "image" | "video" | "audio" | "music"): string => {
      const match = Object.values(mediaConfigs).find(
        (c) => c.form === form && c.configured && Boolean(c.key_mask),
      );
      return match?.provider_id ?? "";
    };

    const compiledSteps: WorkflowStepWithMedia[] = executableNodes.map((node, idx) => {
      const isCheck = node.kind === "compliance";
      const form = effectiveNodeForm(node);
      const upstreamStepIds = wires
        .filter((w) => w.to === node.id && nodeIdToStepId.has(w.from))
        .map((w) => nodeIdToStepId.get(w.from)!)
        .filter(Boolean);
      const provider = isCheck
        ? ""
        : isMediaForm(form)
          ? (node.engineId && mediaConfigs[node.engineId]?.form === form && mediaConfigs[node.engineId]?.configured
              ? node.engineId
              : pickMediaProvider(form))
          : (node.engineId || defaultCraftProvider);
      return {
        id: `cs-n-${idx}`,
        kind: isCheck ? "check" : "craft",
        title: `${node.title} (${node.version || "v1"})`,
        tool: isCheck ? "Local step" : isMediaForm(form) ? `Draft ${formLabel(form)}` : "Draft engine",
        provider,
        detail: (node.locks ?? []).join(", ") || node.body.slice(0, 64),
        enabled: true,
        ...(!isCheck ? { form } : {}),
        sourceNodeId: node.id,
        sourceBoardId: board.id,
        ...(upstreamStepIds.length > 0 ? { upstreamStepIds: [...new Set(upstreamStepIds)] } : {}),
      };
    });

    const finalName = name.trim() || `${board.name.replace(" Board", "")} · Closed Loop`;
    const steps: WorkflowStepWithMedia[] = [
      { id: "cs-1", kind: "collect", title: "Collect topic", tool: "Local step", provider: "", detail: "Use selected topic or step detail", enabled: true },
      ...compiledSteps,
      { id: "cs-pub", kind: "publish", title: "Distribute", tool: "Bluesky confirmation", provider: "", detail: "Creates a pending confirmation before publishing", enabled: true },
      { id: "cs-ev", kind: "evolve", title: "Record run summary", tool: "Local step", provider: "", detail: "Record draft reference and publish status", enabled: true },
    ];
    const workflow: WorkflowWithRun = {
      id: `wf-${Date.now()}`,
      name: finalName,
      schedule: "Manual",
      paused: false,
      autoApprove: false,
      platforms: [...data.studio.selectedPlatforms],
      sourceBoardId: board.id,
      frozenRules: compiled.frozenLocks.length ? compiled.frozenLocks : ["Canvas Craft Baseline"],
      awaitingApproval: false,
      lastRun: "Never",
      steps,
    };
    dispatch({ type: "workflow/promoteCanvas", workflow, sourceBoardId: board.id, scope });
    dispatch({ type: "ui/toast", text: `Promoted "${finalName}" to Workflows` });
    onClose();
    navigateWithStore(dispatch, "workflows");
  };

  return (
    <Modal id="promoteWorkflowDialog" title={DIALOG_TITLES.promoteWorkflowDialog} wide onClose={onClose}>
      <div style={{ display: "grid", gap: spacing.md }}>
        <DialogInput id="promote-wf-name" label="Workflow name" value={name} onChange={setName} />
        {hasSelection ? (
          <div data-testid="promote-selection-note" style={{ fontSize: 12, color: "var(--ink-muted)" }}>
            Preview: {selectedNodes.length} selected nodes
            {preview.ignoredWireCount > 0
              ? ` · ignored ${preview.ignoredWireCount} cross-selection wire dependencies`
              : ""}
          </div>
        ) : null}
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
