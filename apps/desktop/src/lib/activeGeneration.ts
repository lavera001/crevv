// activeGeneration.ts — Module-level registry for in-flight generation jobs.
//
// Keeps streaming text, thinking text, phase, progress hints, and cancel
// handles alive across view navigation (e.g. Home creates a Project and
// immediately navigates to Project Copilot without killing the live stream).

import { useEffect, useState } from "react";
import type { DraftPhase } from "./draftSession";

export interface ActiveGenerationEntry {
  projectId: string;
  threadId?: string;
  msgId?: string | null;
  phase: DraftPhase;
  engineLabel: string;
  streamText: string;
  thinkingText: string;
  progressHint: string | null;
  error: string | null;
  stalled: boolean;
  startedAt: number;
  cancel?: () => void;
}

type Listener = () => void;

const listeners = new Set<Listener>();
const jobs = new Map<string, ActiveGenerationEntry>();

function emit(): void {
  listeners.forEach((l) => l());
}

export function setActiveGeneration(projectId: string, entry: ActiveGenerationEntry): void {
  if (!projectId) return;
  jobs.set(projectId, entry);
  emit();
}

export function patchActiveGeneration(
  projectId: string,
  patch: Partial<ActiveGenerationEntry>,
): void {
  if (!projectId) return;
  const cur = jobs.get(projectId);
  if (!cur) return;
  jobs.set(projectId, { ...cur, ...patch });
  emit();
}

export function clearActiveGeneration(projectId: string): void {
  if (!projectId) return;
  if (jobs.delete(projectId)) emit();
}

export function getActiveGeneration(projectId: string | undefined): ActiveGenerationEntry | null {
  if (!projectId) return null;
  return jobs.get(projectId) ?? null;
}

export function resetActiveGenerationsForTests(): void {
  jobs.clear();
  emit();
}

export function useProjectGeneration(projectId: string | undefined): ActiveGenerationEntry | null {
  const [entry, setEntry] = useState<ActiveGenerationEntry | null>(() => getActiveGeneration(projectId));
  useEffect(() => {
    setEntry(getActiveGeneration(projectId));
    const onChange = () => setEntry(getActiveGeneration(projectId));
    listeners.add(onChange);
    return () => {
      listeners.delete(onChange);
    };
  }, [projectId]);
  return entry;
}
