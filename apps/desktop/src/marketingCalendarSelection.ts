/**
 * marketingCalendarSelection.ts — TS mirror of the store's CalendarSelection
 * encoding (CV-58). Only the 4-region grammar is mirrored: no event table,
 * no date rules. The Rust `encode`/`decode` in marketing_calendar.rs is the
 * authority; fixed vectors in the test pin the two implementations together.
 *
 * Wire format: `default=<CODE>|manual=<CSV>` where CODE ∈ {US, UK, CA, AU}
 * and CSV is a comma-joined, de-duplicated list (empty means "use default").
 */

export type RegionCode = "US" | "UK" | "CA" | "AU";

export const REGION_CODES: readonly RegionCode[] = ["US", "UK", "CA", "AU"] as const;

const REGION_SET = new Set<string>(REGION_CODES);

export type CalendarSelection = {
  default_region: RegionCode;
  manual_regions: RegionCode[];
};

export const DEFAULT_SELECTION: CalendarSelection = { default_region: "US", manual_regions: [] };

function isRegionCode(value: string): value is RegionCode {
  return REGION_SET.has(value);
}

/// Mirror of CalendarSelection::encode().
export function formatSelection(selection: CalendarSelection): string {
  return `default=${selection.default_region}|manual=${selection.manual_regions.join(",")}`;
}

/// Mirror of CalendarSelection::decode(). Returns null on any malformed
/// fragment or unknown region code, matching the Rust Option::None branch.
/// Duplicate manual codes are dropped in first-seen order, like Rust.
export function parseSelection(encoded: string): CalendarSelection | null {
  const parts = encoded.split("|");
  if (parts.length !== 2) return null;
  const defaultPart = parts[0];
  const manualPart = parts[1];
  if (!defaultPart.startsWith("default=") || !manualPart.startsWith("manual=")) return null;
  const defaultCode = defaultPart.slice("default=".length);
  if (!isRegionCode(defaultCode)) return null;
  const manualCode = manualPart.slice("manual=".length);
  const manual: RegionCode[] = [];
  if (manualCode !== "") {
    for (const code of manualCode.split(",")) {
      if (!isRegionCode(code)) return null;
      if (!manual.includes(code)) manual.push(code);
    }
  }
  return { default_region: defaultCode, manual_regions: manual };
}

/// Effective regions: manual wins when non-empty, else the default.
export function effectiveRegions(selection: CalendarSelection): RegionCode[] {
  return selection.manual_regions.length > 0
    ? selection.manual_regions.slice()
    : [selection.default_region];
}
