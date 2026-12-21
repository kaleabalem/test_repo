/**
 * Formatting and text-safety helpers shared by the UI, exports and prompts.
 * Pure functions with no dependencies, safe on server and client.
 */

import type { ISODate, Period } from "@/lib/db/types";

// ---------------------------------------------------------------- money

/** Accounting format: 1,234.56 and (1,234.56). No currency symbol by default. */
export function formatMoney(
  cents: number | null | undefined,
  opts: { symbol?: boolean; blankZero?: boolean; currency?: string } = {},
): string {
  if (cents === null || cents === undefined || Number.isNaN(cents)) return "";
  if (cents === 0 && opts.blankZero) return "";
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100).toLocaleString("en-US");
  const frac = String(abs % 100).padStart(2, "0");
  const sym = opts.symbol ? currencySymbol(opts.currency) : "";
  const body = `${sym}${whole}.${frac}`;
  return cents < 0 ? `(${body})` : body;
}

/** $1,234.56 / ($1,234.56). */
export function formatUsd(cents: number | null | undefined): string {
  return formatMoney(cents, { symbol: true });
}

/** Compact for dashboards: $12.4k, $1.2M. */
export function formatCompact(cents: number): string {
  const dollars = cents / 100;
  const abs = Math.abs(dollars);
  let body: string;
  if (abs >= 1_000_000) body = `$${(abs / 1_000_000).toFixed(1)}M`;
  else if (abs >= 10_000) body = `$${(abs / 1_000).toFixed(1)}k`;
  else body = `$${abs.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  return dollars < 0 ? `(${body})` : body;
}

function currencySymbol(currency = "USD"): string {
  switch (currency) {
    case "USD":
    case "CAD":
    case "AUD":
      return "$";
    case "GBP":
      return "£";
    case "EUR":
      return "€";
    default:
      return "";
  }
}

/**
 * Parse a money string into integer cents. Accepts "1,234.56", "(1,234.56)",
 * "-$1,234.56", "1234.5", "1.234,56" is NOT supported (US formats only).
 * Returns null when the text is not a number.
 */
export function toCents(input: string | number | null | undefined): number | null {
  if (input === null || input === undefined) return null;
  if (typeof input === "number") return Number.isFinite(input) ? Math.round(input * 100) : null;
  let s = input.trim();
  if (!s) return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  if (/\bCR\b/i.test(s)) s = s.replace(/\bCR\b/i, "");
  if (/\bDR\b/i.test(s)) {
    negative = !negative;
    s = s.replace(/\bDR\b/i, "");
  }
  s = s.replace(/[$£€,\s]/g, "");
  if (s.startsWith("-")) {
    negative = !negative;
    s = s.slice(1);
  } else if (s.endsWith("-")) {
    negative = !negative;
    s = s.slice(0, -1);
  } else if (s.startsWith("+")) {
    s = s.slice(1);
  }
  if (!/^\d*\.?\d*$/.test(s) || s === "" || s === ".") return null;
  const [whole, frac = ""] = s.split(".");
  // Round half up on the third decimal without touching floats.
  const fracPadded = (frac + "000").slice(0, 3);
  let cents = Number(whole || "0") * 100 + Number(fracPadded.slice(0, 2));
  if (Number(fracPadded[2]) >= 5) cents += 1;
  return negative ? -cents : cents;
}

export function sumCents(values: (number | null | undefined)[]): number {
  let total = 0;
  for (const v of values) total += v ?? 0;
  return total;
}

// ---------------------------------------------------------------- masking & text safety

/** "...2055". The only way an account identifier is ever shown. */
export function maskAccount(last4: string | null | undefined): string {
  if (!last4) return "";
  return `...${last4.slice(-4)}`;
}

/**
 * Mask sensitive identifiers inside free text (bank descriptions, memos, answers):
 * SSNs, EINs, IBANs, card numbers and long account or routing numbers are reduced
 * to their last four characters. Short reference numbers are left alone.
 */
export function redactSensitive(text: string | null | undefined): string {
  if (!text) return "";
  let out = text;
  // SSN 123-45-6789
  out = out.replace(/(?<!\d)\d{3}-\d{2}-(\d{4})(?!\d)/g, "...$1");
  // EIN 12-3456789
  out = out.replace(/(?<!\d)\d{2}-\d{3}(\d{4})(?!\d)/g, "...$1");
  // IBAN: two letters, two digits, then 11 to 30 alphanumerics (optionally spaced in fours)
  out = out.replace(/\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,4})?\b/g, (m) => {
    const compact = m.replace(/\s/g, "");
    return `...${compact.slice(-4)}`;
  });
  // Card numbers written in groups: 4111 1111 1111 1111 or 4111-1111-1111-1111
  out = out.replace(/(?<!\d)(?:\d{4}[ -]){3}(\d{4})(?!\d)/g, "...$1");
  // Any remaining run of 8 or more digits (account, routing, card numbers), including
  // runs glued to letters such as REF0012345678.
  out = out.replace(/(?<!\d)\d{4,}(\d{4})(?!\d)/g, (m, last4: string) => (m.length >= 8 ? `...${last4}` : m));
  // Runs that are already partially masked, e.g. XXXXXX1234 or ******1234
  out = out.replace(/[Xx*#•]{2,}[ -]?(\d{4})\b/g, "...$1");
  return out;
}

/**
 * Remove em dashes and en dashes from generated text. House style: no em dashes
 * in any memo, question, commentary, email or workbook.
 */
export function noEmDash(text: string | null | undefined): string {
  if (!text) return "";
  return text
    .replace(/\s*\u2014\s*/g, ", ")
    .replace(/\s*\u2015\s*/g, ", ")
    .replace(/(\d)\s*\u2013\s*(\d)/g, "$1 to $2")
    .replace(/\s*\u2013\s*/g, ", ")
    .replace(/ ,/g, ",")
    .replace(/,\s*,/g, ",");
}

/** Text that is about to leave the building: redacted and dash-free. */
export function clientSafe(text: string | null | undefined): string {
  return noEmDash(redactSensitive(text));
}

export function hasEmDash(text: string): boolean {
  return /[\u2013\u2014\u2015]/.test(text);
}

// ---------------------------------------------------------------- dates & periods

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_LONG = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function parts(iso: ISODate): [number, number, number] {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  return [y, m, d];
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function isoDate(y: number, m: number, d: number): ISODate {
  return `${y}-${pad(m)}-${pad(d)}`;
}

/** Today's date in a given IANA timezone. */
export function todayISO(timezone = "America/New_York", now: Date = new Date()): ISODate {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return fmt.format(now);
}

/** "Nov 12" or "Nov 12, 2026". */
export function formatDate(iso: ISODate | null | undefined, opts: { year?: boolean } = {}): string {
  if (!iso) return "";
  const [y, m, d] = parts(iso);
  return opts.year ? `${MONTHS[m - 1]} ${d}, ${y}` : `${MONTHS[m - 1]} ${d}`;
}

/** 11/12/2026, the form QBO shows and expects. */
export function formatDateUS(iso: ISODate | null | undefined): string {
  if (!iso) return "";
  const [y, m, d] = parts(iso);
  return `${pad(m)}/${pad(d)}/${y}`;
}

export function formatTimestamp(ts: string | null | undefined, timezone = "America/New_York"): string {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(d);
}

export function daysBetween(a: ISODate, b: ISODate): number {
  const [ay, am, ad] = parts(a);
  const [by, bm, bd] = parts(b);
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86_400_000);
}

export function addDays(iso: ISODate, days: number): ISODate {
  const [y, m, d] = parts(iso);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return isoDate(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

export function periodOf(iso: ISODate): Period {
  return iso.slice(0, 7);
}

export function periodLabel(period: Period, opts: { long?: boolean } = {}): string {
  const [y, m] = period.split("-").map(Number);
  return `${(opts.long ? MONTHS_LONG : MONTHS)[m - 1]} ${y}`;
}

export function monthShort(period: Period): string {
  return MONTHS[Number(period.slice(5, 7)) - 1];
}

export function addMonths(period: Period, n: number): Period {
  const [y, m] = period.split("-").map(Number);
  const idx = y * 12 + (m - 1) + n;
  return `${Math.floor(idx / 12)}-${pad((idx % 12) + 1)}`;
}

export function daysInMonth(period: Period): number {
  const [y, m] = period.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function periodBounds(period: Period): { start: ISODate; end: ISODate } {
  return { start: `${period}-01`, end: `${period}-${pad(daysInMonth(period))}` };
}

/** The twelve periods of a calendar year. */
export function periodsOfYear(year: number): Period[] {
  return Array.from({ length: 12 }, (_, i) => `${year}-${pad(i + 1)}`);
}

export function comparePeriods(a: Period, b: Period): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The statement close date for a period, clamped to the month's length (31 means month end). */
export function statementCloseDate(period: Period, closeDay: number): ISODate {
  const day = Math.min(Math.max(closeDay, 1), daysInMonth(period));
  return `${period}-${pad(day)}`;
}

// ---------------------------------------------------------------- misc

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

export function titleCase(s: string): string {
  return s
    .replace(/[_-]+/g, " ")
    .toLowerCase()
    .replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

export function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}...`;
}
