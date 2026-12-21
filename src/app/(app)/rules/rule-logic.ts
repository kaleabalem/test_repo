/**
 * Pure logic for standing rules, shared by the rule forms and the server
 * actions. The server runs the same checks again before it saves anything, so a
 * form can never save a rule the checks would refuse.
 */

import type { HoldStatus, ID, Period, StandingRule } from "@/lib/db/types";
import {
  backtestRule,
  buildMemo,
  matchRule,
  normalizePayee,
  normalizeText,
  renderDetail,
  UNCLASSIFIED,
  type BacktestLine,
} from "@/lib/engine/rules";
import { formatUsd, noEmDash, periodLabel, toCents } from "@/lib/format";

/** QBO shows this in place of a category when a line is split across several. */
export const SPLIT_CATEGORY = "-Split-";

/** What a rule form sends to the server. Amounts are cents; null means no bound. */
export interface RuleInput {
  name: string;
  pattern: string;
  match_field: StandingRule["match_field"];
  match_type: StandingRule["match_type"];
  direction: StandingRule["direction"];
  amount_min_cents: number | null;
  amount_max_cents: number | null;
  /** Null applies the rule to every account of the entity. */
  account_id: ID | null;
  target_category: string;
  event: string;
  bucket: string;
  payee_label: string;
  detail_template: string;
  pre_approved: boolean;
}

export const MATCH_TYPE_LABEL: Record<StandingRule["match_type"], string> = {
  contains: "Contains",
  starts_with: "Starts with",
  exact: "Is exactly",
  regex: "Regular expression",
};

export const MATCH_FIELD_LABEL: Record<StandingRule["match_field"], string> = {
  description: "Bank description",
  memo: "QBO memo",
};

export const DIRECTION_LABEL: Record<StandingRule["direction"], string> = {
  any: "Money in or out",
  inflow: "Money in only",
  outflow: "Money out only",
};

export const DIRECTION_SHORT: Record<StandingRule["direction"], string> = {
  any: "In or out",
  inflow: "Money in",
  outflow: "Money out",
};

/** Tokens the DETAIL template understands (see `renderDetail`). */
export const DETAIL_TOKENS_HINT = "Use {month}, {date} or {amount} to fill in each line's own values.";

/** QBO's catch-all accounts are not a classification. */
export function isPlaceholderCategory(name: string): boolean {
  return name === UNCLASSIFIED || name === SPLIT_CATEGORY || /^uncategori[sz]ed\b/i.test(name.trim());
}

/** "Any amount", "Up to $150.00", "$50.00 to $150.00". Amounts are absolute values. */
export function amountRangeLabel(min: number | null, max: number | null): string {
  if (min === null && max === null) return "Any amount";
  if (min !== null && max !== null) return min === max ? `Exactly ${formatUsd(min)}` : `${formatUsd(min)} to ${formatUsd(max)}`;
  if (max !== null) return `Up to ${formatUsd(max)}`;
  return `${formatUsd(min)} and above`;
}

/** Trimmed, dash-free copy of a form's values. EVENT and BUCKET are stored in capitals, the way memos show them. */
export function cleanRuleInput(input: RuleInput): RuleInput {
  const text = (s: string) => noEmDash(s ?? "").replace(/\s+/g, " ").trim();
  return {
    name: text(input.name),
    pattern: input.match_type === "regex" ? (input.pattern ?? "").trim() : text(input.pattern),
    match_field: input.match_field,
    match_type: input.match_type,
    direction: input.direction,
    amount_min_cents: input.amount_min_cents,
    amount_max_cents: input.amount_max_cents,
    account_id: input.account_id || null,
    target_category: (input.target_category ?? "").trim(),
    event: text(input.event).toUpperCase() || "GENERAL",
    bucket: text(input.bucket).toUpperCase(),
    payee_label: text(input.payee_label),
    detail_template: text(input.detail_template),
    pre_approved: Boolean(input.pre_approved),
  };
}

export type RuleField =
  | "name"
  | "pattern"
  | "amount"
  | "account"
  | "target_category"
  | "bucket"
  | "payee_label"
  | "detail_template";

export interface RuleBlocker {
  field: RuleField;
  message: string;
}

/** Everything that stops a rule from being saved, in form order. Empty means it can be saved. */
export function ruleBlockers(
  raw: RuleInput,
  ctx: { coaNames: Iterable<string>; accountIds: Iterable<ID> },
): RuleBlocker[] {
  const input = cleanRuleInput(raw);
  const out: RuleBlocker[] = [];
  const coa = new Set(ctx.coaNames);
  const accounts = new Set(ctx.accountIds);

  if (!input.name) out.push({ field: "name", message: "Give the rule a name." });

  if (!input.pattern) {
    out.push({ field: "pattern", message: "Enter the text the rule looks for." });
  } else if (input.pattern.length > 200) {
    out.push({ field: "pattern", message: "The pattern is too long. Keep it under 200 characters." });
  } else if (input.match_type === "regex") {
    try {
      new RegExp(input.pattern, "i");
    } catch {
      out.push({ field: "pattern", message: "That regular expression is not valid." });
    }
  } else if (input.pattern.replace(/[^A-Za-z0-9]/g, "").length < 3) {
    out.push({
      field: "pattern",
      message: "The pattern needs at least three letters or digits, or it would match almost every line.",
    });
  }

  const { amount_min_cents: min, amount_max_cents: max } = input;
  if ((min !== null && (!Number.isInteger(min) || min < 0)) || (max !== null && (!Number.isInteger(max) || max < 0))) {
    out.push({ field: "amount", message: "Amount limits are positive dollar amounts." });
  } else if (min !== null && max !== null && min > max) {
    out.push({ field: "amount", message: "The minimum amount is above the maximum." });
  }

  if (input.account_id && !accounts.has(input.account_id)) {
    out.push({ field: "account", message: "That account does not belong to this entity." });
  }

  if (!input.target_category || isPlaceholderCategory(input.target_category)) {
    out.push({ field: "target_category", message: "Choose the QBO category this rule assigns." });
  } else if (!coa.has(input.target_category)) {
    out.push({
      field: "target_category",
      message: `"${input.target_category}" is not an active account in this entity's chart of accounts.`,
    });
  }

  if (!input.bucket) out.push({ field: "bucket", message: "Enter the BUCKET for the memo." });
  if (!input.payee_label) out.push({ field: "payee_label", message: "Enter the PAYEE for the memo." });
  if (!input.detail_template) out.push({ field: "detail_template", message: "Enter the DETAIL for the memo." });
  return out;
}

/** A full rule row built from form values, for matching and backtesting before anything is saved. */
export function draftRule(entityId: ID, raw: RuleInput, base?: StandingRule | null): StandingRule {
  const input = cleanRuleInput(raw);
  return {
    id: base?.id ?? "draft",
    entity_id: entityId,
    ...input,
    created_from_hold_id: base?.created_from_hold_id ?? null,
    is_active: true,
    times_applied: base?.times_applied ?? 0,
    last_applied_on: base?.last_applied_on ?? null,
    created_by: base?.created_by ?? "",
    created_at: base?.created_at ?? "",
  };
}

/** Two rules that would match exactly the same lines. */
export function sameMatch(a: Pick<StandingRule, MatchKey>, b: Pick<StandingRule, MatchKey>): boolean {
  return (
    a.match_field === b.match_field &&
    a.match_type === b.match_type &&
    (a.match_type === "regex" ? a.pattern === b.pattern : normalizeText(a.pattern) === normalizeText(b.pattern)) &&
    a.direction === b.direction &&
    a.amount_min_cents === b.amount_min_cents &&
    a.amount_max_cents === b.amount_max_cents &&
    (a.account_id ?? null) === (b.account_id ?? null)
  );
}
type MatchKey =
  | "match_field"
  | "match_type"
  | "pattern"
  | "direction"
  | "amount_min_cents"
  | "amount_max_cents"
  | "account_id";

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Words that name how money moved, not who it went to. On their own they are not a payee. */
const RAIL_WORDS = new Set([
  "ACH",
  "APP",
  "CARD",
  "CASH",
  "CHECK",
  "CHK",
  "CREDIT",
  "DEBIT",
  "DEPOSIT",
  "FROM",
  "IN",
  "ONLINE",
  "OUT",
  "PAYPAL",
  "TO",
  "TRANSFER",
  "VENMO",
  "WIRE",
  "WITHDRAWAL",
  "XFER",
  "ZELLE",
]);

/**
 * The bank's own text from the first key word to the last, when nothing but
 * punctuation sits between the words: "UBER *TRIP" for the key "UBER TRIP".
 */
function literalSpan(text: string, tokens: string[]): string | null {
  let start = -1;
  let end = 0;
  for (const token of tokens) {
    const at = text.indexOf(token, end);
    if (at < 0) return null;
    if (start < 0) start = at;
    else if (/[A-Z0-9]/.test(text.slice(end, at))) return null;
    end = at + token.length;
  }
  return start < 0 ? null : text.slice(start, end);
}

/**
 * A pattern that really matches every one of the given bank descriptions, and
 * is no broader than the payee behind them.
 *
 * Starts from `normalizePayee` (the stable payee key). The key drops punctuation
 * and reference numbers, so it is often not literally inside the bank text. In
 * order of preference:
 *   1. the whole key: "COMCAST BUSINESS";
 *   2. the bank's own text between the first and last key word, when only
 *      punctuation separates them: "UBER *TRIP";
 *   3. the longest run of two or more key words found in every description:
 *      "J HALVORSEN" for "VENMO PAYMENT 1029384756 J HALVORSEN";
 *   4. a regular expression that keeps every key word;
 *   5. a single key word.
 * A word like VENMO or WIRE alone is never offered while anything narrower works:
 * it would sweep in every payee paid the same way.
 */
export function suggestPattern(descriptions: string[]): Pick<StandingRule, "pattern" | "match_type"> {
  const texts = descriptions.map((d) => normalizeText(d)).filter(Boolean);
  if (texts.length === 0) return { pattern: "", match_type: "contains" };
  const key = normalizePayee(descriptions[0]);
  const tokens = key.split(" ").filter(Boolean);
  const inAll = (candidate: string) => texts.every((t) => t.includes(candidate));
  const enough = (candidate: string) => candidate.replace(/[^A-Z0-9]/g, "").length >= 3;
  const namesPayee = (words: string[]) => words.some((w) => !RAIL_WORDS.has(w));

  if (enough(key) && inAll(key)) return { pattern: key, match_type: "contains" };

  const span = literalSpan(normalizeText(descriptions[0]), tokens);
  if (span && span.length <= 80 && enough(span) && inAll(span)) return { pattern: span, match_type: "contains" };

  for (let n = tokens.length - 1; n >= 2; n--) {
    for (let from = 0; from + n <= tokens.length; from++) {
      const words = tokens.slice(from, from + n);
      const candidate = words.join(" ");
      if (namesPayee(words) && enough(candidate) && inAll(candidate)) return { pattern: candidate, match_type: "contains" };
    }
  }

  if (tokens.length > 1) {
    for (const gap of ["\\W+", "\\b.*\\b"]) {
      const source = tokens.map(escapeRegex).join(gap);
      if (source.length > 200) continue;
      const re = new RegExp(source, "i");
      if (texts.every((t) => re.test(t))) return { pattern: source, match_type: "regex" };
    }
  }

  const single = [...tokens.filter((t) => !RAIL_WORDS.has(t)), ...tokens.filter((t) => RAIL_WORDS.has(t))];
  for (const token of single) {
    if (enough(token) && inAll(token)) return { pattern: token, match_type: "contains" };
  }
  return { pattern: key, match_type: "contains" };
}

// ---------------------------------------------------------------- backtest history

/**
 * One past line a draft rule is tested against: a statement line of the entity,
 * with the category it ended up in (the CPA's hold decision, or the category on
 * the QBO line it was matched to) and where that category comes from.
 */
export interface HistoryLine extends BacktestLine {
  period: Period;
  /** Statement line number, when the line comes from a parsed statement. */
  line_no: number | null;
  category_source: "hold" | "qbo" | null;
  /** Citation for the category: who decided the hold, or the QBO row reference. */
  source_ref: string | null;
  hold_status: HoldStatus | null;
}

export interface HistoryRange {
  count: number;
  first: Period | null;
  last: Period | null;
}

export function historyRange(lines: Pick<HistoryLine, "period">[]): HistoryRange {
  let first: Period | null = null;
  let last: Period | null = null;
  for (const l of lines) {
    if (first === null || l.period < first) first = l.period;
    if (last === null || l.period > last) last = l.period;
  }
  return { count: lines.length, first, last };
}

/** "412 past lines, Sep 2026 to Nov 2026". */
export function historyRangeLabel(range: HistoryRange): string {
  const n = `${range.count.toLocaleString("en-US")} past ${range.count === 1 ? "line" : "lines"}`;
  if (!range.first || !range.last) return n;
  return range.first === range.last
    ? `${n}, ${periodLabel(range.first)}`
    : `${n}, ${periodLabel(range.first)} to ${periodLabel(range.last)}`;
}

/** Does a draft rule match one particular line? Used to warn when a rule would miss the line it is made from. */
export function ruleMatchesLine(
  rule: StandingRule,
  line: { description: string; memo?: string | null; amount_cents: number; account_id: ID },
): boolean {
  return matchRule({ ...rule, is_active: true }, line);
}

// ---------------------------------------------------------------- backtest result

export interface BacktestView {
  /** Past lines the rule would have matched. */
  matched: number;
  /** Matched lines already categorized the same way. */
  agreeing: number;
  /** Matched lines with no category yet: these are the ones the rule would classify. */
  undecided: number;
  /** Matched lines categorized differently. Capped for display; `conflict_count` is the full number. */
  conflicts: HistoryLine[];
  conflict_count: number;
  sample: HistoryLine[];
  range: HistoryRange;
}

const CONFLICTS_SHOWN = 12;

/** Run a draft rule over an entity's history. The same function backs the form preview and the server check. */
export function runBacktest(rule: StandingRule, history: HistoryLine[]): BacktestView {
  const r = backtestRule(rule, history);
  return {
    matched: r.matched,
    agreeing: r.agreeing,
    undecided: r.undecided,
    conflicts: (r.conflicts as HistoryLine[]).slice(0, CONFLICTS_SHOWN),
    conflict_count: r.conflicts.length,
    sample: r.sample as HistoryLine[],
    range: historyRange(history),
  };
}

// ---------------------------------------------------------------- view models

export interface CategoryOption {
  name: string;
  account_type: string;
}

/** One entity as the rule screens need it. Rules, lines and categories of different entities are never mixed. */
export interface RuleEntityView {
  id: ID;
  short_name: string;
  name: string;
  client_code: string;
  is_excluded: boolean;
  /** Lines under this amount can join the pre-approved lane. Null turns the lane off. */
  auto_lane_under_cents: number | null;
  /** Active chart of accounts, in name order. */
  coa: CategoryOption[];
  /** The entity's bank and card accounts, labeled with the masked last four. */
  accounts: { id: ID; label: string }[];
  /** EVENT and BUCKET values already in use, offered while typing. */
  events: string[];
  buckets: string[];
}

/** Chart of accounts grouped by account type, placeholders left out, for a category select. */
export function categoryGroups(coa: CategoryOption[]): { type: string; names: string[] }[] {
  const groups = new Map<string, string[]>();
  for (const a of coa) {
    if (isPlaceholderCategory(a.name)) continue;
    const type = a.account_type || "Other";
    groups.set(type, [...(groups.get(type) ?? []), a.name]);
  }
  return [...groups.entries()].map(([type, names]) => ({ type, names: names.sort((x, y) => x.localeCompare(y)) }));
}

// ---------------------------------------------------------------- form state

/** A rule as the forms hold it: the same fields as `RuleInput`, with amounts as the text the CPA typed. */
export interface RuleFormState {
  name: string;
  pattern: string;
  match_field: StandingRule["match_field"];
  match_type: StandingRule["match_type"];
  direction: StandingRule["direction"];
  /** Dollars as typed. Blank means no bound. */
  amount_min: string;
  amount_max: string;
  /** Blank applies the rule to every account of the entity. */
  account_id: string;
  target_category: string;
  event: string;
  bucket: string;
  payee_label: string;
  detail_template: string;
  pre_approved: boolean;
}

export const BLANK_RULE_FORM: RuleFormState = {
  name: "",
  pattern: "",
  match_field: "description",
  match_type: "contains",
  direction: "any",
  amount_min: "",
  amount_max: "",
  account_id: "",
  target_category: "",
  event: "GENERAL",
  bucket: "",
  payee_label: "",
  detail_template: "{month}",
  pre_approved: false,
};

const dollarsText = (cents: number | null) => (cents === null ? "" : (cents / 100).toFixed(2));

/** Blank is no bound. Text that is not an amount becomes NaN, which `ruleBlockers` refuses. */
function boundCents(text: string): number | null {
  if (!text.trim()) return null;
  const cents = toCents(text);
  return cents === null ? Number.NaN : cents;
}

export function ruleFormFrom(rule: RuleInput): RuleFormState {
  return {
    name: rule.name,
    pattern: rule.pattern,
    match_field: rule.match_field,
    match_type: rule.match_type,
    direction: rule.direction,
    amount_min: dollarsText(rule.amount_min_cents),
    amount_max: dollarsText(rule.amount_max_cents),
    account_id: rule.account_id ?? "",
    target_category: rule.target_category,
    event: rule.event,
    bucket: rule.bucket,
    payee_label: rule.payee_label,
    detail_template: rule.detail_template,
    pre_approved: rule.pre_approved,
  };
}

export function ruleInputFrom(form: RuleFormState): RuleInput {
  return {
    name: form.name,
    pattern: form.pattern,
    match_field: form.match_field,
    match_type: form.match_type,
    direction: form.direction,
    amount_min_cents: boundCents(form.amount_min),
    amount_max_cents: boundCents(form.amount_max),
    account_id: form.account_id || null,
    target_category: form.target_category,
    event: form.event,
    bucket: form.bucket,
    payee_label: form.payee_label,
    detail_template: form.detail_template,
    pre_approved: form.pre_approved,
  };
}

/** One example memo for a rule, built the way the classifier builds it for a matching line. */
export function ruleMemoExample(
  form: Pick<RuleFormState, "event" | "bucket" | "payee_label" | "detail_template">,
  line: { posted_date: string; amount_cents: number; description: string } | null,
): string {
  const tidy = (s: string) => noEmDash(s ?? "").replace(/\s+/g, " ").trim();
  const detail = tidy(form.detail_template);
  return noEmDash(
    buildMemo({
      event: tidy(form.event).toUpperCase() || "GENERAL",
      bucket: tidy(form.bucket).toUpperCase() || "BUCKET",
      payee: tidy(form.payee_label) || "PAYEE",
      detail: line ? renderDetail(detail, line) : detail || "DETAIL",
      bankText: line ? line.description : "bank text of the matching line",
    }),
  );
}
