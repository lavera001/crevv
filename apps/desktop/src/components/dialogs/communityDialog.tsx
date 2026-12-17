/**
 * communityDialog.tsx — Workflow details（施工图 §3 #9，宽版；CV-49 D22–D23）
 * 负责：社区模板详情步骤/stack，Remix in Studio（remixes+1 + studio 模式/文案/
 * 渠道写回 + 跳 Studio）与 Fork to Workflows（生成 workflow 入列设 active + 跳 Workflows）。
 * 不负责：真实分享/出网；不负责外壳与关闭路径。
 */
import { spacing } from "../../tokens";
import type { Workflow, WorkflowStep } from "../../bridge-contract.draft";
import { useWorkbenchData, useWorkbenchDispatch } from "../state/WorkbenchProvider";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogRow, type DialogProps } from "./bits";

export function CommunityDialog({ onClose, payload }: DialogProps) {
  const data = useWorkbenchData();
  const dispatch = useWorkbenchDispatch();
  const communityId =
    (typeof payload?.communityId === "string" ? payload.communityId : undefined) ?? data.community[0]?.id ?? "";
  const template = data.community.find((c) => c.id === communityId) ?? data.community[0];

  if (!template) {
    return (
      <Modal id="communityDialog" title={DIALOG_TITLES.communityDialog} wide onClose={onClose}>
        <div data-testid="community-detail-empty">No community template selected.</div>
      </Modal>
    );
  }

  const remix = () => {
    dispatch({ type: "community/remix", communityId: template.id });
    dispatch({ type: "ui/toast", text: `Remixed "${template.title}"` });
    dispatch({ type: "nav/set", nav: "studio" });
    onClose();
  };

  const fork = () => {
    const steps: WorkflowStep[] = (template.steps ?? []).map((step, i) => ({
      id: `cs-${i}`,
      kind: i === 0 ? "collect" : i === template.steps.length - 1 ? "publish" : "craft",
      title: step,
      tool: "Crevv",
      provider: "cli-crevv",
      detail: template.title,
      enabled: true,
    }));
    const workflow: Workflow = {
      id: `wf-${Date.now()}`,
      name: template.title,
      schedule: "Manual",
      paused: false,
      autoApprove: false,
      platforms: [...(template.platforms ?? ["instagram", "x"])],
      sourceBoardId: "",
      frozenRules: [template.author],
      awaitingApproval: false,
      lastRun: "Forked",
      steps,
    };
    dispatch({ type: "workflow/create", workflow });
    dispatch({ type: "ui/toast", text: `Forked "${template.title}"` });
    dispatch({ type: "nav/set", nav: "workflows" });
    onClose();
  };

  return (
    <Modal id="communityDialog" title={DIALOG_TITLES.communityDialog} wide onClose={onClose}>
      <div data-testid="community-detail-title" style={{ fontSize: 15, marginBottom: spacing.md }}>
        {template.title} <span style={{ color: "var(--ink-muted)", fontSize: 12 }}>by {template.author}</span>
      </div>
      <div data-testid="community-detail-steps" style={{ display: "grid", gap: spacing.sm }}>
        {(template.steps ?? []).map((step, index) => (
          <DialogRow key={step} id={`community-step-${index}`} label={`0${index + 1}`} value={step} />
        ))}
      </div>
      <div data-testid="community-detail-stack" style={{ marginTop: spacing.md }}>
        {(template.stack ?? []).join(" · ")}
      </div>
      <div data-testid="community-detail-remixes" style={{ marginTop: spacing.sm, fontSize: 12, color: "var(--ink-muted)" }}>
        {template.remixes} remixes
      </div>
      <div style={{ display: "flex", gap: spacing.sm, marginTop: spacing.lg }}>
        <button
          type="button"
          data-testid="community-remix"
          onClick={remix}
          style={{ border: "none", borderRadius: 6, padding: `${spacing.sm} ${spacing.lg}`, background: "var(--accent)", color: "#050505", cursor: "pointer" }}
        >
          Remix in Studio
        </button>
        <button
          type="button"
          data-testid="community-fork"
          onClick={fork}
          style={{ border: "1px solid var(--accent)", borderRadius: 6, padding: `${spacing.sm} ${spacing.lg}`, background: "transparent", color: "var(--ink-ui)", cursor: "pointer" }}
        >
          Fork to Workflows
        </button>
      </div>
    </Modal>
  );
}
