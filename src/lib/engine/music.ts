/**
 * Music and touring engines: show settlements, intercompany pairing and loan
 * amortization. Pure functions.
 */

import type {
  Account,
  CoaAccount,
  Deduction,
  Entity,
  ID,
  ISODate,
  IntercompanyPair,
  LoanPayment,
  LoanSchedule,
  Period,
  QboTransaction,
  ShowSettlement,
  StatementLine,
} from "@/lib/db/types";
import { addDays, addMonths, daysBetween, isoDate, periodOf } from "@/lib/format";

import { normalizeText } from "./rules";

// ---------------------------------------------------------------- show settlements

export function sumDeductions(deductions: Deduction[]): number {
  return deductions.reduce((s, d) => s + d.amount_cents, 0);
}

/** Gross guarantee plus overage, less every itemized deduction. */
export function netPerSettlement(s: Pick<ShowSettlement, "gross_guarantee_cents" | "overage_cents" | "deductions">): number {
  return s.gross_guarantee_cents + s.overage_cents - sumDeductions(s.deductions);
}

export interface DepositCandidate {
  line: StatementLine;
  variance_cents: number;
  days_after_show: number;
  exact: boolean;
}

/**
 * Bank deposits that could be this settlement: inflows in the expected account
 * from the show date to `windowDays` later, closest amount first. The variance is
 * reported as is. A deposit that does not tie is never forced to match.
 */
export function findDepositCandidates(
  settlement: Pick<ShowSettlement, "show_date" | "net_per_settlement_cents" | "expected_account_id">,
  lines: StatementLine[],
  windowDays = 45,
): DepositCandidate[] {
  const net = settlement.net_per_settlement_cents;
  return lines
    .filter((l) => l.amount_cents > 0)
    .filter((l) => !settlement.expected_account_id || l.account_id === settlement.expected_account_id)
    .map((l) => ({
      line: l,
      variance_cents: l.amount_cents - net,
      days_after_show: daysBetween(settlement.show_date, l.posted_date),
      exact: l.amount_cents === net,
    }))
    .filter((c) => c.days_after_show >= -3 && c.days_after_show <= windowDays)
    .filter((c) => c.exact || Math.abs(c.variance_cents) <= Math.max(Math.round(net * 0.2), 50_000))
    .sort(
      (a, b) =>
        Math.abs(a.variance_cents) - Math.abs(b.variance_cents) || a.days_after_show - b.days_after_show,
    )
    .slice(0, 5);
}

export function settlementStatus(
  s: Pick<ShowSettlement, "matched_deposit_cents" | "net_per_settlement_cents" | "document_id" | "status">,
): ShowSettlement["status"] {
  if (s.status === "resolved") return "resolved";
  if (s.matched_deposit_cents === null) return s.document_id ? "awaiting_deposit" : s.status;
  return s.matched_deposit_cents === s.net_per_settlement_cents ? "matched" : "variance";
}

// ---------------------------------------------------------------- intercompany

const TRANSFER_HINT = /\b(TRANSFER|XFER|TFR|WIRE|ZELLE|BOOK|INTERCO|PAYMENT|PMT|EPAY|AUTOPAY)\b/;

export interface PairSuggestion {
  from_entity_id: ID;
  to_entity_id: ID;
  from_account_id: ID;
  to_account_id: ID;
  from_statement_line_id: ID;
  to_statement_line_id: ID;
  txn_date: ISODate;
  amount_cents: number;
  kind: IntercompanyPair["kind"];
  period: Period;
  note: string;
}

/**
 * Find money that left one entity and arrived in another: equal and opposite
 * amounts within a few days, where at least one side reads like a transfer or
 * names the other account. Suggestions only. Nothing is eliminated until the CPA
 * confirms the pair.
 */
export function detectIntercompany(
  lines: StatementLine[],
  accounts: Account[],
  entities: Entity[],
  alreadyPaired: Set<ID>,
  windowDays = 3,
): PairSuggestion[] {
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const entityById = new Map(entities.map((e) => [e.id, e]));
  const eligible = lines.filter((l) => {
    const a = accountById.get(l.account_id);
    const e = entityById.get(l.entity_id);
    return a && e && !alreadyPaired.has(l.id);
  });
  const outs = eligible.filter((l) => l.amount_cents < 0);
  const ins = eligible.filter((l) => l.amount_cents > 0);
  const used = new Set<ID>();
  const result: PairSuggestion[] = [];

  for (const out of outs) {
    const fromAcct = accountById.get(out.account_id)!;
    const outText = normalizeText(out.description);
    let best: StatementLine | null = null;
    let bestScore = 0;
    for (const inn of ins) {
      if (used.has(inn.id) || inn.entity_id === out.entity_id) continue;
      if (inn.amount_cents !== -out.amount_cents) continue;
      const apart = Math.abs(daysBetween(out.posted_date, inn.posted_date));
      if (apart > windowDays) continue;
      const toAcct = accountById.get(inn.account_id)!;
      const inText = normalizeText(inn.description);
      let score = 0;
      if (outText.includes(toAcct.account_mask)) score += 3;
      if (inText.includes(fromAcct.account_mask)) score += 3;
      if (TRANSFER_HINT.test(outText)) score += 1;
      if (TRANSFER_HINT.test(inText)) score += 1;
      const other = entityById.get(inn.entity_id)!;
      if (outText.includes(normalizeText(other.short_name))) score += 2;
      score -= apart * 0.25;
      if (score > bestScore) {
        best = inn;
        bestScore = score;
      }
    }
    if (best && bestScore >= 1.5) {
      used.add(best.id);
      const toAcct = accountById.get(best.account_id)!;
      // Paying down a card held by another entity shows as a credit on the card.
      const kind: IntercompanyPair["kind"] = toAcct.account_type === "credit_card" ? "card_payment" : "transfer";
      result.push({
        from_entity_id: out.entity_id,
        to_entity_id: best.entity_id,
        from_account_id: out.account_id,
        to_account_id: best.account_id,
        from_statement_line_id: out.id,
        to_statement_line_id: best.id,
        txn_date: out.posted_date,
        amount_cents: Math.abs(out.amount_cents),
        kind,
        period: periodOf(out.posted_date),
        note:
          kind === "card_payment"
            ? `${entityById.get(out.entity_id)!.short_name} paid the ${entityById.get(best.entity_id)!.short_name} card.`
            : `Transfer from ${entityById.get(out.entity_id)!.short_name} to ${entityById.get(best.entity_id)!.short_name}.`,
      });
    }
  }
  return result;
}

export interface DueRow {
  /** The entity that is owed. */
  creditor_entity_id: ID;
  /** The entity that owes. */
  debtor_entity_id: ID;
  /** Net amount the debtor owes the creditor. Always positive. */
  balance_cents: number;
  pair_count: number;
}

/**
 * Due-To / Due-From schedule from confirmed pairs. Money sent from A to B means B
 * owes A (unless it is repaid by a pair going the other way).
 */
export function dueSchedule(pairs: Pick<IntercompanyPair, "from_entity_id" | "to_entity_id" | "amount_cents" | "status">[]): DueRow[] {
  const net = new Map<string, { a: ID; b: ID; cents: number; n: number }>();
  for (const p of pairs) {
    if (p.status !== "confirmed") continue;
    const [a, b] = [p.from_entity_id, p.to_entity_id].sort();
    const key = `${a}|${b}`;
    const row = net.get(key) ?? { a, b, cents: 0, n: 0 };
    // Positive means b owes a.
    row.cents += p.from_entity_id === a ? p.amount_cents : -p.amount_cents;
    row.n += 1;
    net.set(key, row);
  }
  return [...net.values()]
    .filter((r) => r.cents !== 0)
    .map((r) => ({
      creditor_entity_id: r.cents > 0 ? r.a : r.b,
      debtor_entity_id: r.cents > 0 ? r.b : r.a,
      balance_cents: Math.abs(r.cents),
      pair_count: r.n,
    }));
}

// ---------------------------------------------------------------- loans

export type ScheduleRow = Pick<
  LoanPayment,
  "seq" | "due_date" | "payment_cents" | "principal_cents" | "interest_cents" | "balance_after_cents"
>;

/** Level-payment amortization, in whole cents. The final payment absorbs rounding. */
export function levelPayment(principalCents: number, annualRateBps: number, termMonths: number): number {
  const r = annualRateBps / 10_000 / 12;
  if (r === 0) return Math.round(principalCents / termMonths);
  return Math.round((principalCents * r) / (1 - Math.pow(1 + r, -termMonths)));
}

export function amortize(
  loan: Pick<LoanSchedule, "original_principal_cents" | "annual_rate_bps" | "term_months" | "first_payment_date" | "payment_cents">,
): ScheduleRow[] {
  const rows: ScheduleRow[] = [];
  const r = loan.annual_rate_bps / 10_000 / 12;
  let balance = loan.original_principal_cents;
  const [y, m, d] = loan.first_payment_date.split("-").map(Number);
  const firstPeriod = `${y}-${String(m).padStart(2, "0")}`;
  for (let i = 0; i < loan.term_months && balance > 0; i++) {
    const interest = Math.round(balance * r);
    const last = i === loan.term_months - 1;
    let principal = Math.min(loan.payment_cents - interest, balance);
    if (last) principal = balance;
    const payment = principal + interest;
    balance -= principal;
    const period = addMonths(firstPeriod, i);
    const [py, pm] = period.split("-").map(Number);
    const dim = new Date(Date.UTC(py, pm, 0)).getUTCDate();
    rows.push({
      seq: i + 1,
      due_date: isoDate(py, pm, Math.min(d, dim)),
      payment_cents: payment,
      principal_cents: principal,
      interest_cents: interest,
      balance_after_cents: balance,
    });
  }
  return rows;
}

export interface SplitCheck {
  status: LoanPayment["status"];
  qbo_row_ref: string | null;
  qbo_principal_cents: number | null;
  qbo_interest_cents: number | null;
  /** QBO principal minus scheduled principal. */
  principal_variance_cents: number | null;
  note: string;
}

/**
 * Check that the QBO entry for a loan payment splits principal and interest the
 * way the amortization schedule says. A payment booked entirely to the loan (or
 * entirely to interest) is the common error this catches.
 */
export function checkLoanSplit(
  payment: Pick<LoanPayment, "due_date" | "payment_cents" | "principal_cents" | "interest_cents">,
  loan: Pick<LoanSchedule, "liability_account" | "interest_account" | "match_pattern" | "payment_account_id">,
  txns: QboTransaction[],
  today: ISODate,
): SplitCheck {
  const pattern = normalizeText(loan.match_pattern);
  const txn = txns.find(
    (t) =>
      !t.is_voided &&
      (!loan.payment_account_id || t.account_id === loan.payment_account_id) &&
      t.amount_cents === -payment.payment_cents &&
      Math.abs(daysBetween(t.txn_date, payment.due_date)) <= 7 &&
      (!pattern || normalizeText(`${t.payee ?? ""} ${t.memo ?? ""}`).includes(pattern)),
  );
  if (!txn) {
    return {
      status: payment.due_date > today ? "scheduled" : "missing",
      qbo_row_ref: null,
      qbo_principal_cents: null,
      qbo_interest_cents: null,
      principal_variance_cents: null,
      note: payment.due_date > today ? "Not due yet." : "No matching payment found in QBO.",
    };
  }
  const liab = loan.liability_account.toLowerCase();
  const intr = loan.interest_account.toLowerCase();
  let principal = 0;
  let interest = 0;
  if (txn.splits && txn.splits.length > 0) {
    for (const s of txn.splits) {
      const c = s.category.toLowerCase();
      if (c === liab) principal += Math.abs(s.amount_cents);
      else if (c === intr) interest += Math.abs(s.amount_cents);
    }
  } else if ((txn.category ?? "").toLowerCase() === liab) {
    principal = Math.abs(txn.amount_cents);
  } else if ((txn.category ?? "").toLowerCase() === intr) {
    interest = Math.abs(txn.amount_cents);
  }
  const ok = principal === payment.principal_cents && interest === payment.interest_cents;
  return {
    status: ok ? "matched" : "split_mismatch",
    qbo_row_ref: txn.row_ref,
    qbo_principal_cents: principal,
    qbo_interest_cents: interest,
    principal_variance_cents: principal - payment.principal_cents,
    note: ok
      ? "QBO split agrees with the schedule."
      : !txn.splits || txn.splits.length === 0
        ? `Booked entirely to "${txn.category ?? "uncategorized"}". It should be split between principal and interest.`
        : "QBO split does not agree with the amortization schedule.",
  };
}

// ---------------------------------------------------------------- label advances

const ADVANCE_RE = /\b(ADVANCE|RECOUP|RECOUPABLE|TOUR SUPPORT|LABEL FUNDING)\b/;
const INCOME_TYPES = new Set(["income", "other income", "revenue"]);

export interface AdvanceFinding {
  txn: QboTransaction;
  liability_account: string;
  reason: string;
}

/**
 * Label advances and recoupable tour support booked to income. They are a
 * liability until recouped, so each one is surfaced with a proposed reclass.
 */
export function detectLabelAdvances(txns: QboTransaction[], coa: CoaAccount[]): AdvanceFinding[] {
  const type = new Map(coa.map((a) => [a.name.toLowerCase(), a.account_type.toLowerCase()]));
  const liability =
    coa.find((a) => a.is_active && /advance|recoup/i.test(a.name) && /liabilit/i.test(a.account_type))?.name ??
    "Label Advances (Recoupable)";
  return txns
    .filter((t) => !t.is_voided && t.amount_cents > 0)
    .filter((t) => ADVANCE_RE.test(normalizeText(`${t.payee ?? ""} ${t.memo ?? ""}`)))
    .filter((t) => INCOME_TYPES.has(type.get((t.category ?? "").toLowerCase()) ?? ""))
    .map((t) => ({
      txn: t,
      liability_account: liability,
      reason: `QBO row ${t.row_ref} reads as a label advance or recoupable tour support but is booked to "${t.category}". Advances are a balance sheet liability until recouped, not operating income.`,
    }));
}

export { addDays };
