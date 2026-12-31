/**
 * communityDialog.tsx — Workflow details（施工图 §3 #9，宽版；CV-49 D22–D23）
 * 负责：社区模板详情步骤/stack，Remix in Studio（remixes+1 + studio 模式/文案/
 * 渠道写回 + 跳 Studio）与 Fork to Workflows（生成 workflow 入列设 active + 跳 Workflows）。
 * 不负责：真实分享/出网；不负责外壳与关闭路径。
 */
import { spacing } from "../../tokens";
import type { Workflow, WorkflowStep } from "../../bridge-contract.draft";
import { useAvailableEngines } from "../../lib/engines";
import { findFirstRunnableEngine } from "../../lib/workflowRunner";
import { useWorkbenchData, useWorkbenchDispatch } from "../state/WorkbenchProvider";
import { navigateWithStore } from "../navigate";
import { Modal } from "../ui/Modal";
import { DIALOG_TITLES } from "./ids";
import { DialogRow, type DialogProps } from "./bits";

const UNSUPPORTED_STEP_CLAIM_RE =
  /\b(visuals?|images?|photos?|videos?|audio|music|bgm|storyboard|crop|variants?|cuts?|shots?|re-?roll|lighting|color\s*grade|lufs|bpm|sidechain|normalize|duck|master|export\s+per-destination|header\s+set|48\s*h|48-hour|metrics?|analytics|retention|reads|saves|memory|cover|upload|16:9|4:5|1:1)\b|生图|生成图|视觉|视频|音频|音乐|裁剪|分镜|混音|48\s*小时|数据回收|阅读数|收藏数|写入\s*Memory|写回\s*Memory|更新\s*Memory/i;

export function sanitizeForkedStepTitle(rawTitle: string, kind: WorkflowStep["kind"]): string {
  const trimmed = rawTitle.trim();
  if (trimmed && !UNSUPPORTED_STEP_CLAIM_RE.test(trimmed)) {
    return trimmed;
  }
  if (kind === "collect") return "Collect topic";
  if (kind === "publish") return "Distribute";
  return "Draft";
}

function forkedStepDetail(kind: WorkflowStep["kind"]): string {
  if (kind === "collect") return "Use selected topic or step detail";
  if (kind === "publish") return "Creates a pending confirmation before publishing";
  return "Optional stage — generate text draft";
}

export function CommunityDialog({ onClose, payload }: DialogProps) {
  const data = useWorkbenchData();
  const dispatch = useWorkbenchDispatch();
  const { engines } = useAvailableEngines();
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
    onClose();
    navigateWithStore(dispatch, "studio");
  };

  const fork = () => {
    const defaultCraftProvider = findFirstRunnableEngine(engines)?.engine_id ?? "";
    const steps: WorkflowStep[] = (template.steps ?? []).map((step, i) => {
      const kind = i === 0 ? "collect" : i === template.steps.length - 1 ? "publish" : "craft";
      return {
        id: `cs-${i}`,
        kind,
        title: sanitizeForkedStepTitle(step, kind),
        tool: kind === "craft" ? "Draft engine" : kind === "publish" ? "Bluesky confirmation" : "Local step",
        provider: kind === "craft" ? defaultCraftProvider : "",
        detail: forkedStepDetail(kind),
        enabled: true,
      };
    });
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
      lastRun: "Never",
      steps,
    };
    dispatch({ type: "workflow/create", workflow });
    dispatch({ type: "ui/toast", text: `Forked "${template.title}"` });
    onClose();
    navigateWithStore(dispatch, "workflows");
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
      <div style={{ display: "flex", justifyContent: "flex-end", flexWrap: "wrap", gap: spacing.sm, marginTop: spacing.lg }}>
        <button
          type="button"
          className="pill-btn pill-outline pill-sm"
          data-testid="community-fork"
          onClick={fork}
        >
          Fork to Workflows
        </button>
        <button
          type="button"
          className="pill-btn pill-dark pill-sm"
          data-testid="community-remix"
          onClick={remix}
        >
          Remix in Studio
        </button>
      </div>
    </Modal>
  );
}
