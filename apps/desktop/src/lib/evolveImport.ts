/**
 * evolveImport.ts — Local manual metrics & RFC 4180 CSV parser for Evolve (05).
 *
 * Fail-whole-file validation: any malformed row rejects the entire import with
 * per-row error messages and zero partial writes.
 */

import type { ClosedLoopState } from "../bridge-contract.draft";

export type AnalyticsItem = ClosedLoopState["analytics"][number];

export const EVOLVE_MAX_ENTRIES = 8;

export interface ParsedMetricsRow {
  row: number;
  title: string;
  reads: number;
  saves: number;
  date: string;
  insight: string;
}

export interface RowValidationError {
  row: number;
  message: string;
}

export type MetricsParseResult =
  | { ok: true; rows: ParsedMetricsRow[] }
  | { ok: false; errors: RowValidationError[] };

export function todayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

export function isValidIsoDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function parseNonNegativeInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 0) return null;
  return n;
}

/** Parse RFC 4180 CSV records supporting quoted fields, escaped quotes, CRLF/LF. */
export function parseRfc4180Csv(input: string): { ok: true; records: string[][] } | { ok: false; error: string } {
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let justClosedQuote = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
          justClosedQuote = true;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (justClosedQuote) {
      if (ch === "," || ch === "\r" || ch === "\n") {
        justClosedQuote = false;
      } else {
        return { ok: false, error: "Unexpected character after closing quote" };
      }
    }

    if (ch === '"') {
      if (field.length > 0) {
        return { ok: false, error: "Unexpected quote inside unquoted field" };
      }
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && input[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      if (row.some((cell) => cell.trim() !== "")) records.push(row);
      row = [];
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    return { ok: false, error: "Unclosed quoted field in CSV" };
  }

  row.push(field);
  if (row.some((cell) => cell.trim() !== "")) records.push(row);

  return { ok: true, records };
}

export function validateManualMetrics(input: {
  title: string;
  reads: string;
  saves: string;
  date?: string;
  insight?: string;
}): MetricsParseResult {
  const errors: RowValidationError[] = [];
  const title = input.title.trim();
  const reads = parseNonNegativeInt(input.reads);
  const saves = parseNonNegativeInt(input.saves);
  const dateRaw = (input.date ?? "").trim();
  const date = dateRaw || todayIsoDate();
  const insight = (input.insight ?? "").trim();

  if (!title) errors.push({ row: 1, message: "Title is required." });
  if (reads === null) errors.push({ row: 1, message: "Reads must be a non-negative whole number." });
  if (saves === null) errors.push({ row: 1, message: "Saves must be a non-negative whole number." });
  if (dateRaw && !isValidIsoDate(dateRaw)) {
    errors.push({ row: 1, message: `Invalid date "${dateRaw}". Use YYYY-MM-DD.` });
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    rows: [{ row: 1, title, reads: reads!, saves: saves!, date, insight }],
  };
}

export function parseEvolveCsv(csvText: string): MetricsParseResult {
  const cleaned = csvText.replace(/^\uFEFF/, "");
  if (!cleaned.trim()) {
    return { ok: false, errors: [{ row: 0, message: "CSV file is empty." }] };
  }

  const parsed = parseRfc4180Csv(cleaned);
  if (!parsed.ok) {
    return { ok: false, errors: [{ row: 0, message: parsed.error }] };
  }

  if (parsed.records.length === 0) {
    return { ok: false, errors: [{ row: 0, message: "CSV file is empty." }] };
  }

  const headers = parsed.records[0].map((h) => h.trim().toLowerCase());
  const titleIdx = headers.indexOf("title");
  const readsIdx = headers.indexOf("reads");
  const savesIdx = headers.indexOf("saves");
  const dateIdx = headers.indexOf("date");
  const insightIdx = headers.indexOf("insight");

  const missing: string[] = [];
  if (titleIdx === -1) missing.push("title");
  if (readsIdx === -1) missing.push("reads");
  if (savesIdx === -1) missing.push("saves");
  if (missing.length > 0) {
    return {
      ok: false,
      errors: [{ row: 1, message: `Missing required CSV header(s): ${missing.join(", ")}. Expected title,reads,saves[,date,insight].` }],
    };
  }

  const dataRecords = parsed.records.slice(1);
  if (dataRecords.length === 0) {
    return { ok: false, errors: [{ row: 0, message: "CSV contains a header row but no data rows." }] };
  }
  if (dataRecords.length > EVOLVE_MAX_ENTRIES) {
    return {
      ok: false,
      errors: [{ row: 0, message: `CSV has ${dataRecords.length} rows; max ${EVOLVE_MAX_ENTRIES} rows per import.` }],
    };
  }

  const fallbackDate = todayIsoDate();
  const rows: ParsedMetricsRow[] = [];
  const errors: RowValidationError[] = [];

  dataRecords.forEach((cols, idx) => {
    const rowNum = idx + 2;
    const title = (cols[titleIdx] ?? "").trim();
    const readsRaw = cols[readsIdx] ?? "";
    const savesRaw = cols[savesIdx] ?? "";
    const dateRaw = dateIdx >= 0 ? (cols[dateIdx] ?? "").trim() : "";
    const insight = insightIdx >= 0 ? (cols[insightIdx] ?? "").trim() : "";

    const reads = parseNonNegativeInt(readsRaw);
    const saves = parseNonNegativeInt(savesRaw);

    if (!title) errors.push({ row: rowNum, message: "title is required." });
    if (reads === null) errors.push({ row: rowNum, message: `reads "${readsRaw.trim()}" must be a non-negative whole number.` });
    if (saves === null) errors.push({ row: rowNum, message: `saves "${savesRaw.trim()}" must be a non-negative whole number.` });
    if (dateRaw && !isValidIsoDate(dateRaw)) {
      errors.push({ row: rowNum, message: `date "${dateRaw}" must be a valid YYYY-MM-DD date.` });
    }

    if (title && reads !== null && saves !== null && (!dateRaw || isValidIsoDate(dateRaw))) {
      rows.push({ row: rowNum, title, reads, saves, date: dateRaw || fallbackDate, insight });
    }
  });

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, rows };
}

export function buildAnalyticsItem(
  row: ParsedMetricsRow,
  sourceLabel: string,
  idSuffix: string,
): AnalyticsItem {
  const prefix = `[Source: ${sourceLabel} · ${row.date}]`;
  const note = row.insight ? ` ${row.insight}` : " Recorded post metrics.";
  return {
    id: `ev-${idSuffix}`,
    title: row.title,
    reads: String(row.reads),
    saves: String(row.saves),
    insight: `${prefix}${note}`,
    applied: false,
  };
}
