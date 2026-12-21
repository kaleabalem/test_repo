/**
 * Shared CSV plumbing for the ingest parsers. Pure functions: no I/O, no LLM.
 *
 * Every parser keeps the 1-based row number of the source file next to what it
 * reads, so anything it reports can be cited back to the exact row.
 */

import Papa from "papaparse";

import type { ISODate } from "@/lib/db/types";
import { daysInMonth, isoDate, toCents } from "@/lib/format";

/** A parser problem the uploader can act on. The message is written for the CPA. */
export class ParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ParseError";
  }
}

/**
 * Something a person should look at.
 * - review: the import cannot be trusted until someone checks it (document becomes needs_review).
 * - note: context that does not put the figures in doubt.
 */
export interface ParseIssue {
  line_no: number | null;
  note: string;
  severity: "review" | "note";
}

export const review = (note: string, line_no: number | null = null): ParseIssue => ({ line_no, note, severity: "review" });
export const note = (text: string, line_no: number | null = null): ParseIssue => ({ line_no, note: text, severity: "note" });

/** Decode uploaded bytes as text. Handles the UTF-8 and UTF-16 byte order marks Excel writes. */
export function decodeText(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  return new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, "");
}

const DELIMITERS = [",", "\t", ";", "|"] as const;

/**
 * The delimiter that appears most often outside quotes. QBO exports open with
 * title rows that contain no delimiter at all, which throws off detection that
 * only looks at the first lines, so the whole head of the file is counted.
 */
function guessDelimiter(text: string): string {
  const counts = new Map<string, number>(DELIMITERS.map((d) => [d, 0]));
  let quoted = false;
  const limit = Math.min(text.length, 20_000);
  for (let i = 0; i < limit; i++) {
    const ch = text[i];
    if (ch === '"') quoted = !quoted;
    else if (!quoted && counts.has(ch)) counts.set(ch, counts.get(ch)! + 1);
  }
  let best = ",";
  let bestCount = 0;
  for (const d of DELIMITERS) {
    const n = counts.get(d)!;
    if (n > bestCount) {
      best = d;
      bestCount = n;
    }
  }
  return best;
}

/**
 * Every row of the file as cells, blank rows included, so `rows[i]` is file row `i + 1`.
 * Cells keep their leading spaces (QBO indents nested accounts); use `cell()` to read them trimmed.
 */
export function readRows(text: string): string[][] {
  const clean = text.replace(/^\uFEFF/, "");
  if (!clean.trim()) throw new ParseError("The file is empty.");
  const res = Papa.parse<string[]>(clean, { delimiter: guessDelimiter(clean), skipEmptyLines: false });
  return res.data.map((r) => (Array.isArray(r) ? r.map((c) => (c === null || c === undefined ? "" : String(c))) : []));
}

export function cell(row: string[] | undefined, index: number | null | undefined): string {
  if (!row || index === null || index === undefined || index < 0) return "";
  return (row[index] ?? "").replace(/\u00a0/g, " ").trim();
}

/** Header text reduced to lowercase words: "Check or Slip #" becomes "check or slip". */
export function normHeader(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Index of the first header cell matching one of the aliases, in alias priority order. */
export function findColumn(header: string[], aliases: readonly string[]): number | null {
  for (const alias of aliases) {
    const i = header.indexOf(alias);
    if (i >= 0) return i;
  }
  return null;
}

export const isBlankRow = (row: string[]): boolean => row.every((c) => !c || !c.trim());

/** The last cell of a row that reads as money, with its value. */
export function lastMoneyCell(row: string[], skip: number[] = []): number | null {
  for (let i = row.length - 1; i >= 0; i--) {
    if (skip.includes(i)) continue;
    const v = money(row[i]);
    if (v !== null) return v;
  }
  return null;
}

/** Money as integer cents, or null when the cell is blank or not a number. */
export function money(text: string | null | undefined): number | null {
  if (text === null || text === undefined) return null;
  const s = text.replace(/\u00a0/g, " ").trim();
  if (!s || s === "-" || s === "--") return null;
  return toCents(s.replace(/\bUSD\b/i, ""));
}

// ---------------------------------------------------------------- dates

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function build(y: number, m: number, d: number): ISODate | null {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  if (y < 100) y += y < 70 ? 2000 : 1900;
  if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1) return null;
  if (d > daysInMonth(`${y}-${String(m).padStart(2, "0")}`)) return null;
  return isoDate(y, m, d);
}

/**
 * Read a date cell. US formats by default (11/02/2026, 11-02-26, Nov 2, 2026,
 * 2026-11-02, 02-Nov-2026). Pass `dayFirst` for files written as 02/11/2026.
 * A trailing time is ignored. Returns null rather than guessing.
 */
export function parseDate(text: string | null | undefined, opts: { dayFirst?: boolean } = {}): ISODate | null {
  if (!text) return null;
  const s = text.replace(/\u00a0/g, " ").trim();
  if (!s) return null;

  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ].*)?$/.exec(s);
  if (m) return build(Number(m[1]), Number(m[2]), Number(m[3]));

  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})(?:\s.*)?$/.exec(s);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    return opts.dayFirst ? build(Number(m[3]), b, a) : build(Number(m[3]), a, b);
  }

  // Nov 2, 2026 / November 2 2026
  m = /^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/.exec(s);
  if (m) {
    const mi = MONTH_NAMES.indexOf(m[1].slice(0, 3).toLowerCase());
    return mi < 0 ? null : build(Number(m[3]), mi + 1, Number(m[2]));
  }

  // 02-Nov-2026 / 2 Nov 2026 / 02 November 26
  m = /^(\d{1,2})[-\s]([A-Za-z]{3,9})\.?[-\s,]+(\d{2}|\d{4})$/.exec(s);
  if (m) {
    const mi = MONTH_NAMES.indexOf(m[2].slice(0, 3).toLowerCase());
    return mi < 0 ? null : build(Number(m[3]), mi + 1, Number(m[1]));
  }
  return null;
}

/**
 * True when the dates in a file can only be read day first: at least one has a
 * first number above 12 and none has a second number above 12.
 */
export function looksDayFirst(samples: string[]): boolean {
  let firstOver = 0;
  let secondOver = 0;
  for (const s of samples) {
    const m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})/.exec(s.trim());
    if (!m) continue;
    if (Number(m[1]) > 12) firstOver++;
    if (Number(m[2]) > 12) secondOver++;
  }
  return firstOver > 0 && secondOver === 0;
}
