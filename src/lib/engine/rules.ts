/**
 * Standing rules engine. Pure functions: no I/O, no LLM.
 *
 * Standing rules are the first and cheapest classifier. A rule match is the
 * strongest evidence there is (the CPA wrote it), so matched lines never reach
 * Claude at all.
 */

import type { HoldItem, ID, ISODate, StandingRule } from "@/lib/db/types";
import { formatDateUS, periodLabel, periodOf } from "@/lib/format";

export const UNCLASSIFIED = "Unclassified / Hold";
export const LOW_CONFIDENCE_LABEL = "Low Confidence (Payee Only)";

// ---------------------------------------------------------------- text normalization

export function normalizeText(s: string | null | undefined): string {
  return (s ?? "").toUpperCase().replace(/\s+/g, " ").trim();
}

const NOISE_PREFIXES = [
  /^(POS|DEBIT CARD|CHECKCARD|CHECK CARD|CARD) (PURCHASE|DEBIT|WITHDRAWAL)\b/,
  /^(CHECKCARD|CHECK CARD|DEBIT CARD|POS)\b/,
  /^PURCHASE AUTHORIZED ON \d{2}\/\d{2}\b/,
  /^RECURRING (PAYMENT|PURCHASE|DEBIT)( AUTHORIZED ON \d{2}\/\d{2})?\b/,
  /^(ACH|ELECTRONIC|ONLINE|EXTERNAL|PREAUTHORIZED|PRE-AUTHORIZED) (DEBIT|CREDIT|PAYMENT|WITHDRAWAL|DEPOSIT|PMT)\b/,
  /^(DEBIT|CREDIT|WITHDRAWAL|DEPOSIT|PAYMENT)\b[ :-]*/,
  /^(ORIG CO NAME|ORIG)[: ]+/,
  /^(SQ|TST|PP|PAYPAL|SP|IN|DD|GOOGLE|APL|APPLE\.COM\/BILL) ?\*+ ?/,
];

const STOP_TOKENS = new Set([
  "INC",
  "LLC",
  "CO",
  "CORP",
  "LTD",
  "THE",
  "USA",
  "US",
  "WWW",
  "COM",
  "HTTPS",
  "ID",
  "REF",
  "PPD",
  "CCD",
  "WEB",
  "TEL",
  "DES",
  "INDN",
  "TRACE",
  "CONF",
  "PMT",
  "PAYMENT",
  "PURCHASE",
]);

const US_STATES =
  /\b(AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC)\b$/;

/**
 * Reduce a raw bank description to a stable payee key, e.g.
 * "CHECKCARD 1104 UBER *TRIP HELP.UBER.COM CA 2449215" -> "UBER TRIP".
 * Used to group repetitive charges and to seed standing-rule patterns.
 */
export function normalizePayee(description: string | null | undefined): string {
  let s = normalizeText(description);
  if (!s) return "";
  for (let i = 0; i < 3; i++) {
    const before = s;
    for (const re of NOISE_PREFIXES) s = s.replace(re, "").trim();
    s = s.replace(/^\d{2}\/\d{2}(\/\d{2,4})?\s+/, "").replace(/^\d{3,}\s+/, "");
    if (s === before) break;
  }
  s = s
    .replace(/\b\d{1,2}\/\d{1,2}(\/\d{2,4})?\b/g, " ") // dates
    .replace(/[#*]/g, " ")
    .replace(/\b[A-Z0-9]*\d{3,}[A-Z0-9]*\b/g, " ") // reference numbers
    .replace(/\b[\w-]+\.(COM|NET|ORG|IO|CO)\b/g, " ") // web addresses
    .replace(/[^A-Z0-9&' ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  s = s.replace(US_STATES, "").trim();
  const tokens = s.split(" ").filter((t) => t && !STOP_TOKENS.has(t) && !/^\d+$/.test(t));
  return tokens.slice(0, 3).join(" ");
}

// ---------------------------------------------------------------- matching

export interface RuleTarget {
  description: string;
  memo?: string | null;
  amount_cents: number;
  account_id: ID;
}

const regexCache = new Map<string, RegExp | null>();

function safeRegex(pattern: string): RegExp | null {
  if (regexCache.has(pattern)) return regexCache.get(pattern)!;
  let re: RegExp | null = null;
  if (pattern.length <= 200) {
    try {
      re = new RegExp(pattern, "i");
    } catch {
      re = null;
    }
  }
  regexCache.set(pattern, re);
  return re;
}

export function matchRule(rule: StandingRule, line: RuleTarget): boolean {
  if (!rule.is_active) return false;
  if (rule.account_id && rule.account_id !== line.account_id) return false;
  if (rule.direction === "inflow" && line.amount_cents <= 0) return false;
  if (rule.direction === "outflow" && line.amount_cents >= 0) return false;
  const abs = Math.abs(line.amount_cents);
  if (rule.amount_min_cents !== null && abs < rule.amount_min_cents) return false;
  if (rule.amount_max_cents !== null && abs > rule.amount_max_cents) return false;

  const haystack = normalizeText(rule.match_field === "memo" ? line.memo : line.description);
  const needle = normalizeText(rule.pattern);
  if (!haystack || !needle) return false;
  switch (rule.match_type) {
    case "contains":
      return haystack.includes(needle);
    case "starts_with":
      return haystack.startsWith(needle);
    case "exact":
      return haystack === needle;
    case "regex": {
      const re = safeRegex(rule.pattern);
      return re ? re.test(haystack) : false;
    }
  }
}

/** Most specific rule wins: account-scoped first, then amount-bounded, then the longest pattern. */
export function findRule(rules: StandingRule[], line: RuleTarget): StandingRule | null {
  const hits = rules.filter((r) => matchRule(r, line));
  if (hits.length === 0) return null;
  const score = (r: StandingRule) =>
    (r.account_id ? 1000 : 0) +
    (r.amount_min_cents !== null || r.amount_max_cents !== null ? 500 : 0) +
    (r.match_type === "exact" ? 300 : 0) +
    r.pattern.length;
  return hits.sort((a, b) => score(b) - score(a))[0];
}

// ---------------------------------------------------------------- structured memo

export interface MemoParts {
  event: string;
  bucket: string;
  payee: string;
  detail: string;
  bankText: string;
}

const clean = (s: string) => s.replace(/\|/g, "/").replace(/\s+/g, " ").trim();

/** The house memo standard: `EVENT | BUCKET | PAYEE | DETAIL || bank text`. */
export function buildMemo(p: MemoParts): string {
  const head = [p.event || "GENERAL", p.bucket, p.payee, p.detail].map(clean).join(" | ");
  return `${head} || ${clean(p.bankText)}`;
}

export function parseMemo(memo: string | null | undefined): MemoParts | null {
  if (!memo || !memo.includes("||")) return null;
  const [head, ...rest] = memo.split("||");
  const fields = head.split("|").map((s) => s.trim());
  if (fields.length !== 4) return null;
  return {
    event: fields[0],
    bucket: fields[1],
    payee: fields[2],
    detail: fields[3],
    bankText: rest.join("||").trim(),
  };
}

export function isStructuredMemo(memo: string | null | undefined): boolean {
  return parseMemo(memo) !== null;
}

/** Fill a DETAIL template. Supports {month}, {date} and {amount}. */
export function renderDetail(template: string, line: { posted_date: ISODate; amount_cents: number }): string {
  return template
    .replace(/\{month\}/gi, periodLabel(periodOf(line.posted_date)))
    .replace(/\{date\}/gi, formatDateUS(line.posted_date))
    .replace(/\{amount\}/gi, (Math.abs(line.amount_cents) / 100).toFixed(2));
}

export function applyRule(
  rule: StandingRule,
  line: { posted_date: ISODate; amount_cents: number; description: string },
): { category: string; event: string; bucket: string; payee: string; memo: string } {
  const detail = renderDetail(rule.detail_template, line);
  return {
    category: rule.target_category,
    event: rule.event,
    bucket: rule.bucket,
    payee: rule.payee_label,
    memo: buildMemo({
      event: rule.event,
      bucket: rule.bucket,
      payee: rule.payee_label,
      detail,
      bankText: line.description,
    }),
  };
}

// ---------------------------------------------------------------- backtest (Rule Radar)

export interface BacktestLine extends RuleTarget {
  id: ID;
  posted_date: ISODate;
  /** Category the CPA already approved for this line, if any. */
  decided_category: string | null;
}

export interface BacktestResult {
  matched: number;
  /** Matched lines already approved to the same category. */
  agreeing: number;
  /** Matched lines already approved to a DIFFERENT category. Review before saving. */
  conflicts: BacktestLine[];
  /** Matched lines with no decision yet: these would auto-classify. */
  undecided: number;
  sample: BacktestLine[];
}

/** Run a draft rule against history before saving it. */
export function backtestRule(rule: StandingRule, lines: BacktestLine[]): BacktestResult {
  const hits = lines.filter((l) => matchRule({ ...rule, is_active: true }, l));
  const conflicts = hits.filter(
    (l) => l.decided_category !== null && l.decided_category !== rule.target_category,
  );
  const agreeing = hits.filter((l) => l.decided_category === rule.target_category).length;
  return {
    matched: hits.length,
    agreeing,
    conflicts,
    undecided: hits.filter((l) => l.decided_category === null).length,
    sample: hits.slice(0, 8),
  };
}

export interface RuleSuggestion {
  group_key: string;
  entity_id: ID;
  target_category: string;
  event: string;
  bucket: string;
  payee_label: string;
  /** How many approved lines support this suggestion. */
  support: number;
  total_cents: number;
  hold_ids: ID[];
}

/**
 * Rule Radar: find payees the CPA has approved to the same category three or
 * more times with no standing rule covering them yet.
 */
export function suggestRules(
  holds: HoldItem[],
  rules: StandingRule[],
  minSupport = 3,
): RuleSuggestion[] {
  const decided = holds.filter(
    (h) =>
      ["approved", "batched", "posted"].includes(h.status) &&
      h.decided_category &&
      h.group_key &&
      !h.matched_rule_id,
  );
  const groups = new Map<string, HoldItem[]>();
  for (const h of decided) {
    const key = `${h.entity_id}::${h.group_key}`;
    groups.set(key, [...(groups.get(key) ?? []), h]);
  }
  const out: RuleSuggestion[] = [];
  for (const items of groups.values()) {
    if (items.length < minSupport) continue;
    const categories = new Set(items.map((h) => h.decided_category));
    if (categories.size !== 1) continue; // inconsistent history: not safe to automate
    const first = items[0];
    const covered = rules.some(
      (r) =>
        r.entity_id === first.entity_id &&
        matchRule(r, {
          description: first.bank_description,
          memo: first.qbo_memo,
          amount_cents: first.amount_cents,
          account_id: first.account_id,
        }),
    );
    if (covered) continue;
    out.push({
      group_key: first.group_key,
      entity_id: first.entity_id,
      target_category: first.decided_category!,
      event: first.decided_event || "GENERAL",
      bucket: first.decided_bucket || "",
      payee_label: first.decided_payee || first.group_key,
      support: items.length,
      total_cents: items.reduce((s, h) => s + h.amount_cents, 0),
      hold_ids: items.map((h) => h.id),
    });
  }
  return out.sort((a, b) => b.support - a.support);
}
