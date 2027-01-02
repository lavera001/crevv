// Pure canonical workflow step kind normalization and stage badge metadata.
// Zero React / runner imports so UI and workflowRunner share the exact same mapping.

export type CanonicalWorkflowStepKind =
  | "collect"
  | "analyze"
  | "craft"
  | "check"
  | "approval"
  | "publish"
  | "evolve";

export const STAGE_KIND_BADGE: Record<CanonicalWorkflowStepKind, { label: string; cls: string }> = {
  collect: { label: "01 Collect", cls: "badge-sky" },
  analyze: { label: "02 Analyze", cls: "badge-violet" },
  craft: { label: "03 Draft", cls: "badge-amber" },
  check: { label: "03b Check", cls: "badge-neutral" },
  approval: { label: "04a Approval", cls: "badge-amber" },
  publish: { label: "04 Distribute", cls: "badge-sky" },
  evolve: { label: "05 Evolve", cls: "badge-active" },
};

export function stageKindToTab(
  kind: CanonicalWorkflowStepKind,
): "collect" | "analyze" | "craft" | "publish" | "evolve" {
  if (kind === "check") return "craft";
  if (kind === "approval") return "publish";
  return kind;
}

const KIND_ALIASES: Record<string, CanonicalWorkflowStepKind> = {
  collect: "collect",
  source: "collect",
  sources: "collect",
  intake: "collect",
  gather: "collect",
  research: "collect",
  "01": "collect",

  analyze: "analyze",
  analysis: "analyze",
  plan: "analyze",
  strategy: "analyze",
  outline: "analyze",
  "02": "analyze",

  craft: "craft",
  draft: "craft",
  write: "craft",
  generate: "craft",
  compose: "craft",
  create: "craft",
  "03": "craft",

  check: "check",
  verify: "check",
  lint: "check",
  compliance: "check",
  drift: "check",
  qa: "check",
  "03b": "check",

  approval: "approval",
  approve: "approval",
  gate: "approval",
  manual_approval: "approval",
  human_gate: "approval",
  approval_gate: "approval",
  "04a": "approval",

  publish: "publish",
  distribute: "publish",
  distribution: "publish",
  post: "publish",
  send: "publish",
  schedule: "publish",
  "04": "publish",

  evolve: "evolve",
  retro: "evolve",
  metrics: "evolve",
  feedback: "evolve",
  learn: "evolve",
  summary: "evolve",
  analytics: "evolve",
  "05": "evolve",
};

const DRAFT_INTENT_RE = /\b(draft|write|script|compose|outline)\b/i;
const APPROVAL_TITLE_RE = /\b(manual\s+approval|approval\s+gate|human\s+approval|04a)\b/i;
const PUBLISH_TITLE_RE = /\b(04\s*distribute|confirm\s*&\s*publish|publish\s+to|distribute)\b/i;
const PUBLISH_EXCLUDE_RE = /\b(prepare|draft|write|script)\b/i;
const EVOLVE_TITLE_RE = /\b(05\s*evolve|evolve|feedback\s+loop|retrospective|post-publish\s+review|metrics\s+review)\b/i;
const CHECK_TITLE_RE = /\b(03b\s*check|compliance\s+gate|drift\s+guard|claim\s+check|self-check)\b/i;
const COLLECT_TITLE_RE = /\b(01\s*collect|collect\s+signals|signal\s+intake)\b/i;
const ANALYZE_TITLE_RE = /\b(02\s*analyze|analyze\s+signals)\b/i;

function inferKindFromTitle(title: string): CanonicalWorkflowStepKind | null {
  if (APPROVAL_TITLE_RE.test(title)) return "approval";
  if (PUBLISH_TITLE_RE.test(title) && !PUBLISH_EXCLUDE_RE.test(title)) return "publish";
  if (EVOLVE_TITLE_RE.test(title) && !DRAFT_INTENT_RE.test(title)) return "evolve";
  if (CHECK_TITLE_RE.test(title)) return "check";
  if (COLLECT_TITLE_RE.test(title)) return "collect";
  if (ANALYZE_TITLE_RE.test(title)) return "analyze";
  return null;
}

/**
 * Normalize a workflow step kind to its canonical stage, handling legacy
 * aliases and mis-tagged generic "craft"/"draft" steps whose title clearly
 * marks an approval gate, distribute, evolve, check, collect, or analyze stage.
 */
export function normalizeWorkflowStepKind(
  kind: string | null | undefined,
  title?: string | null,
): CanonicalWorkflowStepKind {
  const raw = String(kind ?? "").trim().toLowerCase();
  const mapped = raw ? KIND_ALIASES[raw] : undefined;
  const cleanTitle = String(title ?? "").trim();

  if (mapped && mapped !== "craft") {
    return mapped;
  }
  if (cleanTitle) {
    const inferred = inferKindFromTitle(cleanTitle);
    if (inferred) return inferred;
  }
  return "craft";
}
