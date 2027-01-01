import { getLocalTodayParts, type Campaign } from "../bridge-contract.draft";

export interface GeneratedPlanSlot {
  id: string;
  date: string;
  time: string;
  title: string;
  body: string;
  personaId: string;
  platforms: string[];
  assetIds: string[];
  draftId?: string;
}

export function planTimes(plan: Campaign): string[] {
  const n = Math.max(1, Number(plan.perDay) || 1);
  return Array.from({ length: n }, (_, i) => {
    const hour = 9 + Math.round((i * 11) / Math.max(1, n - 1 || 1));
    return `${String(Math.min(23, hour)).padStart(2, "0")}:00`;
  });
}

export function planDateList(plan: Campaign): string[] {
  const days = Math.max(1, Number(plan.days) || 1);
  const [y, m, d] = (plan.startDate || getLocalTodayParts().todayIso).split("-").map(Number);
  return Array.from({ length: days }, (_, i) => {
    const dt = new Date(y, m - 1, d);
    dt.setDate(dt.getDate() + i);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
  });
}

export function buildPlanSlotEvents(plan: Campaign, stamp: string, draftIds: string[] = []): GeneratedPlanSlot[] {
  const times = planTimes(plan);
  const events: GeneratedPlanSlot[] = [];
  planDateList(plan).forEach((iso, di) => {
    times.forEach((time, ti) => {
      events.push({
        id: `ev-${plan.id}-${di}-${ti}-${stamp}`,
        date: iso,
        time,
        title: `${plan.name} · ${String(di + 1).padStart(2, "0")}.${ti + 1}`,
        body: `Batch slot from “${plan.name}” — ${plan.perDay}/day for ${plan.days} days.`,
        personaId: plan.personaId,
        platforms: [...(plan.platforms || [])],
        assetIds: [...(plan.assetIds || [])],
        ...(draftIds[events.length] ? { draftId: draftIds[events.length] } : {}),
      });
    });
  });
  return events;
}
