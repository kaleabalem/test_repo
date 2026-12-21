/**
 * Statement to QBO tie-out. Pure functions: no I/O, no LLM.
 *
 * The contract is the house rule "never fabricate, net or plug":
 *   statement ending balance
 *     - statement lines that are not in QBO      (each one cited)
 *     + QBO lines that are not on the statement  (each one cited)
 *     - amount differences on paired lines       (each one cited)
 *     = expected QBO balance
 *   expected QBO balance - actual QBO balance = UNEXPLAINED
 *
 * Unexplained is reported to the cent and is never absorbed into an adjustment.
 */

import type { NewRow } from "@/lib/db/defaults";
import type {
  Account,
  AccountPeriod,
  CoaAccount,
  Discrepancy,
  ID,
  ISODate,
  QboTransaction,
  ReconciliationMatch,
  StatementLine,
} from "@/lib/db/types";
import { clientSafe, daysBetween, formatDate, formatUsd, maskAccount } from "@/lib/format";

import { normalizePayee, normalizeText } from "./rules";

// ---------------------------------------------------------------- inputs & outputs

export interface TieoutInput {
  account: Account;
  accountPeriod: Pick<
    AccountPeriod,
    | "id"
    | "period"
    | "opening_balance_cents"
    | "ending_balance_cents"
    | "qbo_balance_cents"
    | "feed_cutoff_date"
    | "statement_end_date"
  >;
  statementLines: StatementLine[];
  /**
   * QBO register lines for this account: everything dated inside the statement
   * period, plus any earlier lines still uncleared (outstanding items).
   */
  qboTxns: QboTransaction[];
  coa: CoaAccount[];
  /** Days either side of the bank date that still count as the same transaction. */
  dateWindowDays: number;
}

export type MatchDraft = NewRow<"reconciliation_matches">;
export type AlertDraft = NewRow<"hygiene_alerts">;

export interface TieoutResult {
  matches: MatchDraft[];
  alerts: AlertDraft[];
  waterfall: Waterfall;
  counts: TieoutCounts;
}

export interface TieoutCounts {
  statement_lines: number;
  qbo_lines: number;
  matched: number;
  missing_after_cutoff: number;
  missing_before_cutoff: number;
  qbo_only: number;
  amount_mismatch: number;
}

export interface WaterfallItem {
  /** Source citation, e.g. "Statement line 14" or "QBO row TD-1042". */
  ref: string;
  date: ISODate;
  description: string;
  amount_cents: number;
  statement_line_id: ID | null;
  qbo_transaction_id: ID | null;
}

export interface WaterfallSection {
  key: Discrepancy;
  title: string;
  hint: string;
  /** How the section moves the statement balance toward the QBO balance. */
  effect: "subtract" | "add";
  items: WaterfallItem[];
  total_cents: number;
}

export interface Waterfall {
  statement_ending_cents: number | null;
  qbo_balance_cents: number | null;
  /** Statement ending minus QBO balance. */
  difference_cents: number | null;
  sections: WaterfallSection[];
  /** Net of every cited item. */
  explained_cents: number;
  expected_qbo_cents: number | null;
  /** Difference minus explained. Zero is the only acceptable value. */
  unexplained_cents: number | null;
  /** Statement ending minus opening minus the sum of its lines. Non-zero means the parse is incomplete. */
  statement_foot_variance_cents: number | null;
  tied: boolean;
}

// ---------------------------------------------------------------- matching

const CARD_PAYMENT_RE =
  /\b(AMEX|AMERICAN EXPRESS|CARD PAYMENT|CREDIT CARD|CREDIT CRD|CARDMEMBER|CARD AUTOPAY|E-?PAYMENT|EPAY|CC PAYMENT|CC PMT)\b/;
const EXPENSE_TYPES = new Set(["expenses", "expense", "cost of goods sold", "other expense", "other expenses"]);

const GENERIC_TOKENS = new Set([
  "ACH", "DEBIT", "CREDIT", "PAYMENT", "PMT", "WIRE", "ONLINE", "TRANSFER", "CHECK", "POS",
  "PURCHASE", "THE", "INC", "LLC", "LTD", "CARD", "DEPOSIT", "WITHDRAWAL", "FROM", "AND",
]);

function tokenSet(text: string | null | undefined): Set<string> {
  return new Set(
    normalizeText(text)
      .replace(/[^A-Z0-9& ]/g, " ")
      .split(" ")
      .filter((t) => t.length > 2 && !/^\d+$/.test(t) && !GENERIC_TOKENS.has(t)),
  );
}

/** Share of the smaller token set that also appears in the other. 0 to 1. */
export function similarity(a: string | null | undefined, b: string | null | undefined): number {
  const A = tokenSet(a);
  const B = tokenSet(b);
  if (A.size === 0 || B.size === 0) return 0;
  let hit = 0;
  for (const t of A) if (B.has(t)) hit++;
  return hit / Math.min(A.size, B.size);
}

/** Text to compare against the bank line: the payee plus the bank text kept after `||` in a structured memo. */
function qboText(t: QboTransaction): string {
  const memo = t.memo ?? "";
  const bank = memo.includes("||") ? memo.slice(memo.indexOf("||") + 2) : memo;
  return [t.payee, bank].filter(Boolean).join(" ");
}

function qboRef(t: QboTransaction): string {
  return `QBO row ${t.row_ref}`;
}

function lineRef(l: StatementLine): string {
  return `Statement line ${l.line_no}`;
}

export function runTieout(input: TieoutInput): TieoutResult {
  const { account, accountPeriod: ap, coa } = input;
  const window = Math.max(0, input.dateWindowDays);
  const endDate = ap.statement_end_date;

  const lines = [...input.statementLines].sort(
    (a, b) => a.posted_date.localeCompare(b.posted_date) || a.line_no - b.line_no,
  );
  const live = input.qboTxns
    .filter((t) => !t.is_voided && (!endDate || t.txn_date <= endDate))
    .sort((a, b) => a.txn_date.localeCompare(b.txn_date) || a.row_ref.localeCompare(b.row_ref));
  const voided = input.qboTxns.filter((t) => t.is_voided);

  const usedLine = new Set<ID>();
  const usedTxn = new Set<ID>();
  const matches: MatchDraft[] = [];

  const base = {
    account_period_id: ap.id,
    account_id: account.id,
    entity_id: account.entity_id,
    period: ap.period,
  };

  const pair = (
    l: StatementLine,
    t: QboTransaction,
    type: ReconciliationMatch["match_type"],
    discrepancy: Discrepancy | null,
    note: string | null,
  ) => {
    usedLine.add(l.id);
    usedTxn.add(t.id);
    matches.push({
      ...base,
      statement_line_id: l.id,
      qbo_transaction_id: t.id,
      match_type: type,
      discrepancy,
      variance_cents: l.amount_cents - t.amount_cents,
      days_apart: daysBetween(l.posted_date, t.txn_date),
      note,
    });
  };

  // Pass 1: same amount, same date.
  for (const l of lines) {
    const t = live.find(
      (q) => !usedTxn.has(q.id) && q.amount_cents === l.amount_cents && q.txn_date === l.posted_date,
    );
    if (t) pair(l, t, "exact", null, null);
  }

  // Pass 2: same amount, within the date window. Nearest date wins, then the closest description.
  for (const l of lines) {
    if (usedLine.has(l.id)) continue;
    let best: QboTransaction | null = null;
    let bestScore = -Infinity;
    for (const q of live) {
      if (usedTxn.has(q.id) || q.amount_cents !== l.amount_cents) continue;
      const apart = Math.abs(daysBetween(l.posted_date, q.txn_date));
      if (apart > window) continue;
      const score = -apart + similarity(l.description, qboText(q));
      if (score > bestScore) {
        best = q;
        bestScore = score;
      }
    }
    if (best) {
      const apart = daysBetween(best.txn_date, l.posted_date);
      pair(l, best, "date_window", null, `Bank date is ${Math.abs(apart)} day${Math.abs(apart) === 1 ? "" : "s"} ${apart >= 0 ? "after" : "before"} the QBO date.`);
    }
  }

  // Pass 3: outstanding items booked earlier (checks, ACH in transit) that clear in this statement.
  for (const l of lines) {
    if (usedLine.has(l.id)) continue;
    const t = live.find(
      (q) =>
        !usedTxn.has(q.id) &&
        q.amount_cents === l.amount_cents &&
        q.txn_date < l.posted_date &&
        ((l.check_number && q.doc_num && l.check_number === q.doc_num) ||
          (q.cleared_status === "uncleared" && similarity(l.description, qboText(q)) >= 0.5)),
    );
    if (t) {
      pair(l, t, "date_window", null, `Booked in QBO on ${formatDate(t.txn_date)}, cleared the bank on ${formatDate(l.posted_date)}.`);
    }
  }

  // Pass 4: same transaction, different amount. Deliberately conservative: same direction,
  // a clear payee match, inside the date window, and exactly one candidate.
  for (const l of lines) {
    if (usedLine.has(l.id)) continue;
    const candidates = live.filter((q) => {
      if (usedTxn.has(q.id)) return false;
      if (Math.sign(q.amount_cents) !== Math.sign(l.amount_cents)) return false;
      if (Math.abs(daysBetween(l.posted_date, q.txn_date)) > window) return false;
      const diff = Math.abs(q.amount_cents - l.amount_cents);
      const limit = Math.max(Math.round(Math.abs(l.amount_cents) * 0.25), 2500);
      if (diff === 0 || diff > limit) return false;
      return similarity(l.description, qboText(q)) >= 0.6;
    });
    if (candidates.length === 1) {
      const t = candidates[0];
      pair(
        l,
        t,
        l.posted_date === t.txn_date ? "exact" : "date_window",
        "amount_mismatch",
        `Bank shows ${formatUsd(l.amount_cents)}, QBO shows ${formatUsd(t.amount_cents)}. Difference ${formatUsd(l.amount_cents - t.amount_cents)}.`,
      );
    }
  }

  // Whatever is left is a real gap. It is listed, never netted.
  const cutoff = ap.feed_cutoff_date;
  for (const l of lines) {
    if (usedLine.has(l.id)) continue;
    const afterCutoff = cutoff !== null && l.posted_date > cutoff;
    matches.push({
      ...base,
      statement_line_id: l.id,
      qbo_transaction_id: null,
      match_type: "unmatched_statement",
      discrepancy: afterCutoff ? "missing_after_cutoff" : "missing_before_cutoff",
      variance_cents: l.amount_cents,
      days_apart: null,
      note: afterCutoff
        ? `Posted after the bank feed cutoff (${formatDate(cutoff)}). Expected to be waiting in For Review.`
        : cutoff
          ? `Posted on or before the feed cutoff (${formatDate(cutoff)}) and still not in QBO. Genuinely missing.`
          : "Not found in the QBO register.",
    });
  }
  for (const t of live) {
    if (usedTxn.has(t.id)) continue;
    matches.push({
      ...base,
      statement_line_id: null,
      qbo_transaction_id: t.id,
      match_type: "unmatched_qbo",
      discrepancy: "qbo_only",
      variance_cents: -t.amount_cents,
      days_apart: null,
      note:
        t.cleared_status === "uncleared"
          ? "In QBO and not yet cleared at the bank. Outstanding at statement end."
          : "In QBO with no matching bank line.",
    });
  }

  const alerts = buildAlerts({ ...input, statementLines: lines }, matches, live, voided, usedTxn, coa);
  const waterfall = buildWaterfall(ap, lines, input.qboTxns, matches);

  const count = (d: Discrepancy) => matches.filter((m) => m.discrepancy === d).length;
  return {
    matches,
    alerts,
    waterfall,
    counts: {
      statement_lines: lines.length,
      qbo_lines: live.length,
      matched: matches.filter((m) => m.statement_line_id && m.qbo_transaction_id).length,
      missing_after_cutoff: count("missing_after_cutoff"),
      missing_before_cutoff: count("missing_before_cutoff"),
      qbo_only: count("qbo_only"),
      amount_mismatch: count("amount_mismatch"),
    },
  };
}

// ---------------------------------------------------------------- waterfall

interface MatchLike {
  statement_line_id?: ID | null;
  qbo_transaction_id?: ID | null;
  discrepancy?: Discrepancy | null;
}

const SECTION_META: Record<Discrepancy, { title: string; hint: string; effect: "subtract" | "add" }> = {
  missing_after_cutoff: {
    title: "On the statement, waiting in For Review",
    hint: "Posted after the bank feed cutoff. QBO has not pulled these in yet.",
    effect: "subtract",
  },
  missing_before_cutoff: {
    title: "On the statement, genuinely missing from QBO",
    hint: "Posted before the feed cutoff and still absent. Needs to be added or found.",
    effect: "subtract",
  },
  qbo_only: {
    title: "In QBO, not on the statement",
    hint: "Outstanding items, or entries with no bank activity behind them.",
    effect: "add",
  },
  amount_mismatch: {
    title: "Paired, but the amounts differ",
    hint: "Same transaction on both sides with a different dollar amount.",
    effect: "subtract",
  },
};

const SECTION_ORDER: Discrepancy[] = [
  "missing_after_cutoff",
  "missing_before_cutoff",
  "qbo_only",
  "amount_mismatch",
];

/**
 * Bank balance to QBO balance, item by item. Recomputed from stored matches so a
 * manual match or unmatch immediately changes the unexplained figure.
 */
export function buildWaterfall(
  ap: Pick<AccountPeriod, "opening_balance_cents" | "ending_balance_cents" | "qbo_balance_cents">,
  lines: StatementLine[],
  txns: QboTransaction[],
  matches: MatchLike[],
): Waterfall {
  const lineById = new Map(lines.map((l) => [l.id, l]));
  const txnById = new Map(txns.map((t) => [t.id, t]));

  const sections: WaterfallSection[] = SECTION_ORDER.map((key) => ({
    key,
    ...SECTION_META[key],
    items: [],
    total_cents: 0,
  }));
  const byKey = new Map(sections.map((s) => [s.key, s]));

  for (const m of matches) {
    if (!m.discrepancy) continue;
    const section = byKey.get(m.discrepancy)!;
    const l = m.statement_line_id ? lineById.get(m.statement_line_id) : undefined;
    const t = m.qbo_transaction_id ? txnById.get(m.qbo_transaction_id) : undefined;
    if (m.discrepancy === "qbo_only" && t) {
      section.items.push({
        ref: qboRef(t),
        date: t.txn_date,
        description: [t.payee, t.memo].filter(Boolean).join(" · ") || t.txn_type,
        amount_cents: t.amount_cents,
        statement_line_id: null,
        qbo_transaction_id: t.id,
      });
    } else if (m.discrepancy === "amount_mismatch" && l && t) {
      section.items.push({
        ref: `${lineRef(l)} vs ${qboRef(t)}`,
        date: l.posted_date,
        description: l.description,
        amount_cents: l.amount_cents - t.amount_cents,
        statement_line_id: l.id,
        qbo_transaction_id: t.id,
      });
    } else if (l) {
      section.items.push({
        ref: lineRef(l),
        date: l.posted_date,
        description: l.description,
        amount_cents: l.amount_cents,
        statement_line_id: l.id,
        qbo_transaction_id: null,
      });
    }
  }
  for (const s of sections) {
    s.items.sort((a, b) => a.date.localeCompare(b.date));
    s.total_cents = s.items.reduce((sum, i) => sum + i.amount_cents, 0);
  }

  const explained = sections.reduce(
    (sum, s) => sum + (s.effect === "subtract" ? s.total_cents : -s.total_cents),
    0,
  );
  const stmt = ap.ending_balance_cents;
  const qbo = ap.qbo_balance_cents;
  const difference = stmt !== null && qbo !== null ? stmt - qbo : null;
  const expected = stmt !== null ? stmt - explained : null;
  const unexplained = difference !== null ? difference - explained : null;
  const foot =
    stmt !== null && ap.opening_balance_cents !== null
      ? stmt - ap.opening_balance_cents - lines.reduce((s, l) => s + l.amount_cents, 0)
      : null;

  return {
    statement_ending_cents: stmt,
    qbo_balance_cents: qbo,
    difference_cents: difference,
    sections,
    explained_cents: explained,
    expected_qbo_cents: expected,
    unexplained_cents: unexplained,
    statement_foot_variance_cents: foot,
    tied: unexplained === 0,
  };
}

// ---------------------------------------------------------------- hygiene alerts

function buildAlerts(
  input: TieoutInput,
  matches: MatchDraft[],
  live: QboTransaction[],
  voided: QboTransaction[],
  usedTxn: Set<ID>,
  coa: CoaAccount[],
): AlertDraft[] {
  const { account, accountPeriod: ap } = input;
  const lines = input.statementLines;
  const alerts: AlertDraft[] = [];
  const base = { entity_id: account.entity_id, account_id: account.id, period: ap.period };
  const acct = `${account.name} ${maskAccount(account.account_mask)}`;
  const unmatchedLineIds = new Set(
    matches.filter((m) => m.match_type === "unmatched_statement").map((m) => m.statement_line_id),
  );

  // Bank feed errors (for example QBO error 377) leave lines out of For Review.
  if (account.feed_status === "error" || account.feed_status === "disconnected") {
    const code = account.feed_error_code ? ` ${account.feed_error_code}` : "";
    alerts.push({
      ...base,
      kind: "feed_error",
      severity: "critical",
      title: account.feed_status === "error" ? `Bank feed error${code} on ${acct}` : `Bank feed disconnected on ${acct}`,
      detail:
        `QBO reports a feed ${account.feed_status === "error" ? `error${code}` : "disconnect"} for this account` +
        (account.feed_last_synced_on ? `, last synced ${formatDate(account.feed_last_synced_on, { year: true })}` : "") +
        ". Lines after that date will not reach For Review until the connection is repaired in QBO.",
      statement_line_ids: [],
      qbo_transaction_ids: [],
      amount_cents: null,
    });
  }

  // Duplicate charges at the bank: same payee, same amount, within a day of each other.
  const seen = new Set<ID>();
  for (let i = 0; i < lines.length; i++) {
    const a = lines[i];
    if (seen.has(a.id) || a.amount_cents >= 0) continue;
    const group = [a];
    for (let j = i + 1; j < lines.length; j++) {
      const b = lines[j];
      if (seen.has(b.id) || b.amount_cents !== a.amount_cents) continue;
      if (Math.abs(daysBetween(a.posted_date, b.posted_date)) > 1) continue;
      const ka = normalizePayee(a.description);
      if (ka && ka === normalizePayee(b.description)) group.push(b);
    }
    if (group.length > 1) {
      group.forEach((g) => seen.add(g.id));
      alerts.push({
        ...base,
        kind: "duplicate_charge",
        severity: "warn",
        title: `Possible duplicate charge: ${normalizePayee(a.description)} ${formatUsd(Math.abs(a.amount_cents))} x${group.length}`,
        detail: `${group.map((g) => `${lineRef(g)} on ${formatDate(g.posted_date)}`).join(", ")} show the same payee and amount. Confirm with the client or dispute with the bank before categorizing both.`,
        statement_line_ids: group.map((g) => g.id),
        qbo_transaction_ids: [],
        amount_cents: a.amount_cents,
      });
    }
  }

  // Duplicate entries in QBO: an unmatched QBO line that mirrors one already matched.
  for (const t of live) {
    if (usedTxn.has(t.id)) continue;
    const twin = live.find(
      (q) =>
        q.id !== t.id &&
        usedTxn.has(q.id) &&
        q.amount_cents === t.amount_cents &&
        Math.abs(daysBetween(q.txn_date, t.txn_date)) <= 1 &&
        similarity(qboText(q), qboText(t)) >= 0.6,
    );
    if (twin) {
      alerts.push({
        ...base,
        kind: "duplicate_charge",
        severity: "warn",
        title: `Possible duplicate entry in QBO: ${formatUsd(Math.abs(t.amount_cents))}`,
        detail: `${qboRef(t)} mirrors ${qboRef(twin)} (same amount, ${formatDate(t.txn_date)}), but the bank shows it once. One of them likely needs to be removed in QBO by the CPA.`,
        statement_line_ids: [],
        qbo_transaction_ids: [t.id, twin.id],
        amount_cents: t.amount_cents,
      });
    }
  }

  // Voided in QBO but cleared at the bank.
  const claimed = new Set<ID>();
  for (const v of voided) {
    const l = lines.find((x) => {
      if (!unmatchedLineIds.has(x.id) || claimed.has(x.id)) return false;
      const sameCheck = x.check_number !== null && x.check_number === v.doc_num;
      // A QBO export shows a voided transaction at 0.00, so its original amount is gone.
      // The check number is then the only link to the bank line.
      if (v.amount_cents === 0) return sameCheck;
      return (
        x.amount_cents === v.amount_cents &&
        (sameCheck || Math.abs(daysBetween(x.posted_date, v.txn_date)) <= Math.max(input.dateWindowDays, 10))
      );
    });
    if (!l) continue;
    claimed.add(l.id);
    alerts.push({
      ...base,
      kind: "voided_but_cleared",
      severity: "critical",
      title: `Voided in QBO but cleared the bank: ${formatUsd(Math.abs(l.amount_cents))}`,
      detail: `${qboRef(v)} (${v.payee ?? v.txn_type}${v.doc_num ? ` #${v.doc_num}` : ""}) is voided in QBO, yet ${lineRef(l)} cleared on ${formatDate(l.posted_date)}. The money left the account, so the void needs to be reversed or the payment re-entered.`,
      statement_line_ids: [l.id],
      qbo_transaction_ids: [v.id],
      amount_cents: l.amount_cents,
    });
  }

  const selfNames = new Set(
    [account.qbo_account_name, account.name].filter(Boolean).map((n) => n!.toLowerCase()),
  );
  const coaType = new Map(coa.map((a) => [a.name.toLowerCase(), a.account_type.toLowerCase()]));

  for (const t of live) {
    const category = (t.category ?? "").toLowerCase();
    if (!category) continue;

    // A bank account coded to itself nets to nothing and hides the real destination.
    if (selfNames.has(category)) {
      alerts.push({
        ...base,
        kind: "self_coded_ach",
        severity: "warn",
        title: `Coded to its own account: ${formatUsd(Math.abs(t.amount_cents))}`,
        detail: `${qboRef(t)} in ${acct} is categorized to "${t.category}", the same account it sits in. The other side of this entry is missing.`,
        statement_line_ids: [],
        qbo_transaction_ids: [t.id],
        amount_cents: t.amount_cents,
      });
      continue;
    }

    // A card payment booked as an expense double counts the spending.
    if (
      account.account_type !== "credit_card" &&
      t.amount_cents < 0 &&
      CARD_PAYMENT_RE.test(normalizeText(qboText(t))) &&
      EXPENSE_TYPES.has(coaType.get(category) ?? "")
    ) {
      alerts.push({
        ...base,
        kind: "card_payment_as_expense",
        severity: "critical",
        title: `Card payment booked as an expense: ${formatUsd(Math.abs(t.amount_cents))}`,
        detail: `${qboRef(t)} is a credit card payment categorized to "${t.category}". The charges are already expensed on the card, so this double counts. It should be a transfer to the card account.`,
        statement_line_ids: [],
        qbo_transaction_ids: [t.id],
        amount_cents: t.amount_cents,
      });
    }
  }

  // Parser uncertainty is surfaced, never silently accepted.
  const unsure = lines.filter((l) => l.ocr_flag);
  if (unsure.length > 0) {
    alerts.push({
      ...base,
      kind: "ocr_ambiguity",
      severity: "info",
      title: `${unsure.length} statement line${unsure.length === 1 ? " needs" : "s need"} a second look`,
      detail: unsure
        .slice(0, 6)
        .map((l) => `${lineRef(l)}: ${l.ocr_note ?? "digit or date was unclear in the PDF"}`)
        .join(" "),
      statement_line_ids: unsure.map((l) => l.id),
      qbo_transaction_ids: [],
      amount_cents: null,
    });
  }

  return alerts;
}

// ---------------------------------------------------------------- closed-period drift

export interface RegisterChange {
  kind: "added" | "removed" | "changed";
  row_ref: string;
  txn_date: ISODate;
  amount_cents: number;
  detail: string;
}

type RegisterRow = Pick<
  QboTransaction,
  "row_ref" | "txn_date" | "amount_cents" | "category" | "is_voided" | "payee"
>;

const effective = (t: RegisterRow) => (t.is_voided ? 0 : t.amount_cents);

/** Stable fingerprint of a QBO register: line count, net amount and a content hash. */
export function fingerprintRegister(txns: RegisterRow[]): string {
  const rows = txns
    .map((t) => `${t.row_ref}|${t.txn_date}|${effective(t)}|${t.category ?? ""}`)
    .sort();
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (const row of rows) {
    for (let i = 0; i < row.length; i++) {
      const ch = row.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ 10, 2654435761);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hash = (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
  const net = txns.reduce((s, t) => s + effective(t), 0);
  return `${rows.length}:${net}:${hash}`;
}

/** Line-level differences between the register that was reconciled and a newer export. */
export function diffRegister(before: RegisterRow[], after: RegisterRow[]): RegisterChange[] {
  const old = new Map(before.map((t) => [t.row_ref, t]));
  const now = new Map(after.map((t) => [t.row_ref, t]));
  const changes: RegisterChange[] = [];
  for (const [ref, t] of now) {
    const prev = old.get(ref);
    if (!prev) {
      changes.push({ kind: "added", row_ref: ref, txn_date: t.txn_date, amount_cents: effective(t), detail: `New line ${t.payee ?? ""} ${formatUsd(effective(t))}`.trim() });
      continue;
    }
    const diffs: string[] = [];
    if (effective(prev) !== effective(t)) diffs.push(`amount ${formatUsd(effective(prev))} to ${formatUsd(effective(t))}`);
    if (prev.txn_date !== t.txn_date) diffs.push(`date ${formatDate(prev.txn_date)} to ${formatDate(t.txn_date)}`);
    if ((prev.category ?? "") !== (t.category ?? "")) diffs.push(`category "${prev.category ?? ""}" to "${t.category ?? ""}"`);
    if (prev.is_voided !== t.is_voided) diffs.push(t.is_voided ? "voided" : "un-voided");
    if (diffs.length) {
      changes.push({ kind: "changed", row_ref: ref, txn_date: t.txn_date, amount_cents: effective(t) - effective(prev), detail: diffs.join("; ") });
    }
  }
  for (const [ref, t] of old) {
    if (!now.has(ref)) {
      changes.push({ kind: "removed", row_ref: ref, txn_date: t.txn_date, amount_cents: -effective(t), detail: `Line removed ${t.payee ?? ""} ${formatUsd(effective(t))}`.trim() });
    }
  }
  return changes.sort((a, b) => a.txn_date.localeCompare(b.txn_date) || a.row_ref.localeCompare(b.row_ref));
}

/**
 * The changes `diffRegister` found, in plain words for an alert: one sentence per
 * row, naming the QBO row reference, its date and what changed, with the reconciled
 * value before the current one. At most `limit` rows are listed, then "And N more."
 * Text that came from QBO (payee, category) is masked and dash-free. The row
 * reference is left as it is, so it matches the reference cited everywhere else.
 */
export function describeRegisterChanges(changes: RegisterChange[], limit = 8): string {
  const shown = changes.slice(0, Math.max(0, limit));
  const sentences = shown.map((c) => {
    const what =
      c.kind === "added"
        ? `added, ${c.detail.replace(/^New line\s*/, "")}`
        : c.kind === "removed"
          ? `removed, ${c.detail.replace(/^Line removed\s*/, "")}`
          : c.detail;
    return `QBO row ${c.row_ref}, ${formatDate(c.txn_date)}: ${clientSafe(what)}.`;
  });
  const more = changes.length - shown.length;
  if (more > 0) sentences.push(`And ${more.toLocaleString("en-US")} more.`);
  return sentences.join(" ");
}
