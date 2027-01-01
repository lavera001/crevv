// generationContext.ts — Shared structured context builder for generation &
// character-count annotation stripper for final draft copy.
//
// Keeps Persona voice, shared Memory rules (shared between Dialog and Persona
// space), project brief, and recent conversation turns attached to every
// generation request without mutating the user's visible `one_liner`.

import type { Persona } from "../bridge-contract.draft";
import type { DraftPhase } from "./draftSession";

export interface MemoryEntryLike {
  id: string;
  scope?: string;
  title?: string;
  text: string;
  locked?: boolean;
}

export interface ChatMessageLike {
  role: string;
  text: string;
}

const COMPLIANCE_LABELS: Record<string, string> = {
  "cn-xhs": "RedNote / Xiaohongshu",
  "cn-wechat": "WeChat / Channels",
  "cn-douyin": "Douyin / Short Video",
  global: "Global (IG / X / YT / LinkedIn)",
};

/**
 * Strip trailing or standalone LLM character/word-count annotations from draft copy.
 * Preserves legitimate prose and numbers inside sentences.
 */
export function stripCharCountAnnotations(input: string): string {
  if (!input) return input;
  let out = input.trimEnd();
  // CV-126: strip leading platform heading + bold count annotation + separator.
  out = out.replace(/^#{1,6}\s+[^\n]*(?:post|draft|thread)[^\n]*\n+\s*[*_~`]*\s*(?:char(?:acter)?|word)\s*count\s*[*_~`]*\s*[:\uFF1A]?\s*[*_~`]*\s*[:\uFF1A]?\s*\d+(?:\s*\/\s*\d+)?[^\n]*\n+(?:[-*_]{3,}\s*\n+)?/i, "");
  out = out.replace(/^\s*[*_~`]*\s*(?:char(?:acter)?|word)\s*count\s*[*_~`]*\s*[:\uFF1A]?\s*[*_~`]*\s*[:\uFF1A]?\s*\d+(?:\s*\/\s*\d+)?[^\n]*\n+(?:[-*_]{3,}\s*\n+)?/i, "");

  // Remove trailing markdown separator + count footer line(s).
  // Matches lines like: "(240 chars)", "[212/280]", "Character count: 240",
  // "*180 characters*", "Word count: 42", "字数\uFF1A120", "（共 120 字）", "(120字)".
  const standaloneLineRe =
    /^(?:[-*_]{3,}\s*)?[*_~`]*\s*(?:(?:\(|\[|（|【)\s*(?:~|≈|approx\.?\s*|about\s*|total\s*|共\s*)?\d+\s*(?:\/\s*\d+\s*(?:chars?|characters?|words?|字|字符)?|(?:chars?|characters?|words?|字|字符))(?:\s*(?:total|count|limit|max|incl\.?\s*spaces?|with\s+spaces?|without\s+spaces?|左右))?\s*(?:\)|\]|）|】)|(?:~|≈|approx\.?\s*|about\s*|total\s*|共\s*)?\d+\s*(?:\/\s*\d+\s*)?(?:chars?|characters?|words?|字|字符)(?:\s*(?:total|count|limit|max|incl\.?\s*spaces?|with\s+spaces?|without\s+spaces?|左右))?|(?:char(?:acter)?|word)\s*count\s*[:\uFF1A]\s*\d+(?:\s*\/\s*\d+)?(?:\s*(?:chars?|characters?|words?))?|(?:字数|字符数)\s*[:\uFF1A]\s*\d+(?:\s*\/\s*\d+)?(?:\s*(?:字|字符))?)\s*[*_~`]*$/i;

  const lines = out.split(/\r?\n/);
  while (lines.length > 0) {
    const last = lines[lines.length - 1]!.trim();
    if (!last) {
      lines.pop();
      continue;
    }
    if (standaloneLineRe.test(last.replace(/[*_~`]/g, "").replace(/[\u2713\u2714]/g, "").trim())) {
      lines.pop();
      continue;
    }
    // Also strip a lone markdown horizontal rule left directly above a removed count line.
    if (lines.length < input.split(/\r?\n/).length && /^[-*_]{3,}$/.test(last)) {
      lines.pop();
      continue;
    }
    break;
  }
  out = lines.join("\n").trimEnd();

  // Remove trailing inline count annotation at the very end of the draft, e.g.:
  // "Hello world. (12 chars)" / "Hello world [240/280]" / "你好世界（共4字）" / "Hello world — 11 characters"
  const inlineSuffixRe =
    /(?:\s+(?:—|--|-|·|\|)\s*\d+\s*(?:\/\s*\d+\s*)?(?:chars?|characters?|words?|字|字符)|\s*(?:\(|\[|（|【)\s*(?:~|≈|approx\.?\s*|about\s*|total\s*|共\s*)?\d+\s*(?:\/\s*\d+\s*(?:chars?|characters?|words?|字|字符)?|(?:chars?|characters?|words?|字|字符))(?:\s*(?:total|count|limit|max|incl\.?\s*spaces?|with\s+spaces?|without\s+spaces?|左右))?\s*(?:\)|\]|）|】))\s*$/i;

  let prev: string;
  do {
    prev = out;
    out = out.replace(inlineSuffixRe, "").trimEnd();
  } while (out !== prev);

  return out;
}

/**
 * Filter shared memory entries relevant to a given persona/project context.
 * Empty/global/brand/voice scopes apply everywhere; locked entries are prioritized.
 */
export function filterMemoryForContext(
  entries: MemoryEntryLike[] | undefined,
  opts?: { personaId?: string; personaName?: string; projectId?: string },
): MemoryEntryLike[] {
  if (!entries?.length) return [];
  const pId = opts?.personaId?.trim().toLowerCase() ?? "";
  const pName = opts?.personaName?.trim().toLowerCase() ?? "";
  const prjId = opts?.projectId?.trim().toLowerCase() ?? "";
  const matched = entries.filter((m) => {
    if (!m.text?.trim() && !m.title?.trim()) return false;
    const scope = (m.scope ?? "").trim().toLowerCase();
    if (!scope || scope === "global" || scope === "all" || scope === "brand" || scope === "voice" || scope === "workspace") {
      return true;
    }
    if (scope === "persona") return true;
    if (scope.startsWith("project:")) {
      return Boolean(prjId && scope === `project:${prjId}`);
    }
    if (scope.startsWith("persona:")) {
      const target = scope.slice("persona:".length).trim();
      return Boolean((pId && target === pId) || (pName && target === pName));
    }
    if (pId && scope.includes(pId)) return true;
    if (pName && scope.includes(pName)) return true;
    if (prjId && scope.includes(prjId)) return true;
    return m.locked === true;
  });
  return [...matched].sort((a, b) => Number(Boolean(b.locked)) - Number(Boolean(a.locked)));
}

/**
 * Build structured Persona + shared Memory prompt context block.
 */
export function buildPersonaContextBlock(
  persona: Partial<Persona> | null | undefined,
  memoryEntries?: MemoryEntryLike[],
  opts?: { projectId?: string },
): string | undefined {
  const parts: string[] = [];
  if (persona?.name?.trim()) {
    const lines: string[] = [`Persona: ${persona.name.trim()}`];
    if (persona.tagline?.trim()) lines.push(`Tagline: ${persona.tagline.trim()}`);
    if (persona.tone?.trim()) lines.push(`Voice & Tone: ${persona.tone.trim()}`);
    if (persona.audience?.trim()) lines.push(`Target Audience: ${persona.audience.trim()}`);
    if (persona.complianceDefault?.trim()) {
      const label = COMPLIANCE_LABELS[persona.complianceDefault] ?? persona.complianceDefault;
      lines.push(`Platform Compliance: ${label}`);
    }
    if (persona.driftTopics?.length) {
      const topics = persona.driftTopics.map((t) => t.trim()).filter(Boolean);
      if (topics.length) lines.push(`Avoid / Drift Guard: ${topics.join(", ")}`);
    }
    parts.push(lines.join("\n"));
  }

  const relevantMemory = filterMemoryForContext(memoryEntries, {
    personaId: persona?.id,
    personaName: persona?.name,
    projectId: opts?.projectId,
  }).slice(0, 8);
  if (relevantMemory.length > 0) {
    const memLines = relevantMemory.map((m) => {
      const label = m.title?.trim() ? `${m.title.trim()}: ` : "";
      const lock = m.locked ? "[Locked] " : "";
      return `- ${lock}${label}${m.text.trim()}`;
    });
    parts.push(`Shared Memory:\n${memLines.join("\n")}`);
  }

  return parts.length ? parts.join("\n\n") : undefined;
}

/**
 * Build a concise transcript of recent dialog turns for context continuity.
 */
export function buildConversationContextBlock(
  messages: ChatMessageLike[] | undefined,
  maxMessages = 8,
): string | undefined {
  if (!messages?.length) return undefined;
  const recent = messages
    .filter((m) => m.text?.trim())
    .slice(-maxMessages)
    .map((m) => {
      const role = m.role === "user" ? "User" : "Assistant";
      const snippet = m.text.trim().replace(/\s+/g, " ");
      return `${role}: ${snippet.length > 320 ? `${snippet.slice(0, 320)}…` : snippet}`;
    });
  if (!recent.length) return undefined;
  return `Recent Conversation:\n${recent.join("\n")}`;
}

/**
 * Combine Persona, shared Memory, Project brief, and recent conversation history
 * into a single structured context string for `draft.generate`.
 */
export function buildGenerationContext(input: {
  persona?: Partial<Persona> | null;
  memoryEntries?: MemoryEntryLike[];
  projectId?: string;
  projectBrief?: string;
  messages?: ChatMessageLike[];
  currentDraft?: string;
}): string | undefined {
  const sections: string[] = [];
  const personaBlock = buildPersonaContextBlock(input.persona, input.memoryEntries, {
    projectId: input.projectId,
  });
  if (personaBlock) sections.push(personaBlock);

  if (input.projectBrief?.trim()) {
    const brief = input.projectBrief.trim();
    sections.push(`Project Brief: ${brief.length > 600 ? `${brief.slice(0, 600)}…` : brief}`);
  }

  const convoBlock = buildConversationContextBlock(input.messages);
  if (convoBlock) sections.push(convoBlock);

  if (input.currentDraft?.trim()) {
    const body = input.currentDraft.trim();
    sections.push(`Current Draft:\n${body.length > 2000 ? `${body.slice(0, 2000)}…` : body}`);
  }

  if (!sections.length) return undefined;
  sections.push("Output clean publishable copy only. Do not append character counts or word counts.");
  return sections.join("\n\n");
}

/**
 * Layered Second Brain relative folder paths matching `crates/store/src/project_files.rs`.
 * Reuses Wave 1 memory scopes without duplicating memory storage.
 */
export function secondBrainPersonaPath(personaId: string): string {
  return `personas/${personaId.trim()}`;
}

export function secondBrainProjectPath(projectId: string, personaId?: string): string {
  const prj = projectId.trim();
  const per = personaId?.trim();
  return per ? `${secondBrainPersonaPath(per)}/projects/${prj}` : `projects/${prj}`;
}

/**
 * Helper to derive a human-readable thinking status label when no raw thinking
 * tokens are streamed yet.
 */
export function thinkingStatusLabel(phase: DraftPhase, hasThinkingText: boolean, hasStreamText: boolean): string {
  if (hasStreamText) return "Drafting…";
  if (hasThinkingText) return "Thinking…";
  if (phase === "queued") return "Queued…";
  if (phase === "waiting") return "Thinking…";
  if (phase === "streaming") return "Generating…";
  return "";
}
