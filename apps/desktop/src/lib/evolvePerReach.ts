/**
 * Evolve per-reach feedback (CV-139).
 * Rates are per reach, never raw totals. Missing/zero reach is honest
 * "no data yet" — Crevv never invents a rate or an algorithm weight.
 */
export type PerReachInput = {
  reach?: number | null;
  likes?: number | null;
  sends?: number | null;
  comments?: number | null;
  saves?: number | null;
};

export type PerReachResult = {
  hasData: boolean;
  rates: Record<string, number>;
  suggestion: string;
};

const ACTIONS: Record<string, string> = {
  sends: "give one specific person a reason to send it to a friend",
  saves: "add a save-worthy checklist or reference",
  comments: "end with a real question people can answer",
  likes: "make the payoff land harder in the opening",
};

export function perReachFeedback(input: PerReachInput): PerReachResult {
  const reach = input.reach ?? 0;
  if (!reach || reach <= 0) {
    return { hasData: false, rates: {}, suggestion: "No per-reach data yet — publish first, then Evolve can compare rates." };
  }
  const rates: Record<string, number> = {};
  for (const key of ["likes", "sends", "comments", "saves"] as const) {
    const v = input[key];
    if (typeof v === "number" && v >= 0) rates[key] = v / reach;
  }
  const entries = Object.entries(rates);
  if (!entries.length) {
    return { hasData: false, rates, suggestion: "Reach is in, but no signal counts yet — nothing to compare." };
  }
  const [weakest] = entries.sort((a, b) => a[1] - b[1])[0];
  return {
    hasData: true,
    rates,
    suggestion: `Weakest signal is ${weakest} per reach — next time ${ACTIONS[weakest]}.`,
  };
}

/** Parse a display count like "1,420" or "12k reads" into a number, else null. */
export function parseDisplayCount(text: string | number | null | undefined): number | null {
  if (typeof text === "number") return text > 0 ? text : null;
  if (!text) return null;
  const m = String(text).replace(/,/g, "").match(/([\d.]+)\s*([km])?/i);
  if (!m) return null;
  const n = parseFloat(m[1]) * (m[2]?.toLowerCase() === "k" ? 1000 : m[2]?.toLowerCase() === "m" ? 1_000_000 : 1);
  return n > 0 ? n : null;
}
