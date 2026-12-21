/**
 * View models and wording shared by the tie-out pages. Pure: no I/O, safe on the
 * server and in client components.
 */

import type { Tone } from "@/components/app/pill";
import type { HoldStatus, HygieneAlert, HygieneKind, ID, ISODate, MatchType } from "@/lib/db/types";
import type { Waterfall } from "@/lib/engine/tieout";
import { formatUsd, plural } from "@/lib/format";

// ---------------------------------------------------------------- proof strip

/**
 * missing   a balance is not on file, so nothing can be proven
 * not_run   balances agree but the lines behind them have not been matched yet
 * tied      tie-out run and unexplained is exactly $0.00 (the only emerald state)
 * open      anything else: an unexplained amount, shown to the cent
 */
export type ProofState = "missing" | "not_run" | "tied" | "open";

export interface ProofCounts {
  missing_after: number;
  missing_before: number;
  qbo_only: number;
  mismatch: number;
  /** Every cited item behind the explained amount. */
  cited: number;
}

export function proofCounts(w: Waterfall): ProofCounts {
  const n = (key: string) => w.sections.find((s) => s.key === key)?.items.length ?? 0;
  const c = {
    missing_after: n("missing_after_cutoff"),
    missing_before: n("missing_before_cutoff"),
    qbo_only: n("qbo_only"),
    mismatch: n("amount_mismatch"),
  };
  return { ...c, cited: c.missing_after + c.missing_before + c.qbo_only + c.mismatch };
}

export function proofState(w: Waterfall, tieoutRun: boolean): ProofState {
  if (w.statement_ending_cents === null || w.qbo_balance_cents === null || w.unexplained_cents === null) return "missing";
  if (w.unexplained_cents !== 0) return "open";
  return tieoutRun ? "tied" : "not_run";
}

function joinAnd(parts: string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** The one plain sentence under the proof strip. Amounts are exact, never rounded. */
export function proofSentence(w: Waterfall, tieoutRun: boolean): string {
  if (w.statement_ending_cents === null && w.qbo_balance_cents === null) {
    return "There is no statement and no QBO balance for this month yet, so there is nothing to prove.";
  }
  if (w.statement_ending_cents === null) {
    return "The statement for this month has not been uploaded, so the QBO balance has nothing to tie to.";
  }
  if (w.qbo_balance_cents === null || w.difference_cents === null || w.unexplained_cents === null) {
    return "There is no QBO balance for this month yet. Upload the QBO Transaction Detail export, or enter the register balance below.";
  }
  const diff = w.difference_cents;
  const unexplained = w.unexplained_cents;
  if (!tieoutRun) {
    return diff === 0
      ? "The statement and QBO balances agree, but the tie-out has not been run yet, so the lines behind them are not proven."
      : `The tie-out has not been run yet, so none of the ${formatUsd(diff)} difference is explained. Run it to match the statement to QBO line by line.`;
  }

  const c = proofCounts(w);
  const parts: string[] = [];
  const missing = c.missing_after + c.missing_before;
  if (missing > 0) {
    const lines = plural(missing, "statement line");
    const be = missing === 1 ? "is" : "are";
    if (c.missing_before === 0) parts.push(`${lines} ${be} not in QBO yet`);
    else if (c.missing_after === 0) parts.push(`${lines} ${be} genuinely missing from QBO`);
    else parts.push(`${lines} are not in QBO (${c.missing_after} waiting in For Review, ${c.missing_before} genuinely missing)`);
  }
  if (c.qbo_only > 0) parts.push(`${plural(c.qbo_only, "QBO row")} ${c.qbo_only === 1 ? "is" : "are"} not on the statement`);
  if (c.mismatch > 0) parts.push(`${plural(c.mismatch, "paired line")} ${c.mismatch === 1 ? "has" : "have"} a different amount in QBO`);

  if (c.cited === 0) {
    return unexplained === 0
      ? "Every statement line is matched to a QBO row and the balances agree. Nothing is left to explain."
      : `Every statement line is matched to a QBO row, yet the balances differ by ${formatUsd(diff)}. No cited item explains it.`;
  }
  const lead = `${cap(joinAnd(parts))}.`;
  const they = c.cited === 1 ? "It explains" : "Together they explain";
  if (unexplained === 0) return `${lead} ${they} the whole difference.`;
  return `${lead} ${they} ${formatUsd(w.explained_cents)} of the ${formatUsd(diff)} difference. ${formatUsd(unexplained)} is still unexplained.`;
}

// ---------------------------------------------------------------- side-by-side grid

/**
 * matched         paired, same amount
 * mismatch        paired, amounts differ
 * missing_after   on the statement after the feed cutoff: waiting in For Review
 * missing_before  on the statement on or before the cutoff: genuinely missing
 * qbo_only        in QBO, not on the statement
 * not_counted     a QBO row the tie-out leaves out (voided, or dated after the statement end)
 * unpaired        on file but not part of the stored tie-out result (not run yet, or changed since)
 */
export type RowKind = "matched" | "mismatch" | "missing_after" | "missing_before" | "qbo_only" | "not_counted" | "unpaired";

export type GridFilter = "all" | "matched" | "missing" | "qbo_only" | "mismatch" | "cited";

export interface GridLine {
  id: ID;
  line_no: number;
  date: ISODate;
  description: string;
  amount_cents: number;
  ocr_flag: boolean;
  ocr_note: string | null;
  hold: { id: ID; status: HoldStatus } | null;
}

export interface GridTxn {
  id: ID;
  row_ref: string;
  date: ISODate;
  /** Payee and memo, the way the register shows them. */
  text: string;
  /** Type, document number and category. */
  meta: string;
  amount_cents: number;
  is_voided: boolean;
  uncleared: boolean;
}

export interface GridRow {
  key: string;
  kind: RowKind;
  match_type: MatchType | null;
  days_apart: number | null;
  /** Statement amount minus QBO amount. */
  variance_cents: number;
  note: string | null;
  line: GridLine | null;
  txn: GridTxn | null;
  sort: string;
}

export function rowMatchesFilter(row: GridRow, filter: GridFilter): boolean {
  switch (filter) {
    case "all":
      return row.kind !== "not_counted";
    case "matched":
      return row.kind === "matched";
    case "missing":
      return row.kind === "missing_after" || row.kind === "missing_before";
    case "qbo_only":
      return row.kind === "qbo_only";
    case "mismatch":
      return row.kind === "mismatch";
    case "cited":
      return row.kind === "missing_after" || row.kind === "missing_before" || row.kind === "qbo_only" || row.kind === "mismatch";
  }
}

export const MISSING_AFTER_TITLE = "After the feed cutoff: waiting in For Review";
export const MISSING_BEFORE_TITLE = "On or before the cutoff: genuinely missing";

/** What the match column says for a row. */
export function matchLabel(row: Pick<GridRow, "kind" | "match_type" | "days_apart" | "variance_cents" | "txn">): {
  label: string;
  detail: string | null;
  tone: Tone;
} {
  const days = row.days_apart === null ? null : Math.abs(row.days_apart);
  const apart = days === null || days === 0 ? null : `${plural(days, "day")} apart`;
  const how = row.match_type === "manual" ? "Manual" : row.match_type === "date_window" ? "Date window" : "Exact";
  switch (row.kind) {
    case "matched":
      return { label: how, detail: row.match_type === "date_window" ? apart : null, tone: "ok" };
    case "mismatch":
      return { label: "Amount mismatch", detail: `Variance ${formatUsd(row.variance_cents)}${apart ? `, ${apart}` : ""}`, tone: "bad" };
    case "missing_after":
      return { label: "Missing from QBO", detail: "After the cutoff", tone: "warn" };
    case "missing_before":
      return { label: "Missing from QBO", detail: "Genuinely missing", tone: "bad" };
    case "qbo_only":
      return { label: "In QBO only", detail: row.txn?.uncleared ? "Outstanding" : "No bank line", tone: row.txn?.uncleared ? "warn" : "bad" };
    case "not_counted":
      return { label: "Not counted", detail: row.txn?.is_voided ? "Voided in QBO" : "After statement end", tone: "idle" };
    case "unpaired":
      return { label: "Not paired", detail: null, tone: "idle" };
  }
}

export const HOLD_STATUS_LABEL: Record<HoldStatus, string> = {
  open: "Open",
  approved: "Approved",
  client_question: "Client question",
  internal_question: "Internal question",
  batched: "Batched",
  posted: "Posted",
  dismissed: "Dismissed",
};

export const HOLD_STATUS_TONE: Record<HoldStatus, Tone> = {
  open: "warn",
  approved: "ai",
  client_question: "warn",
  internal_question: "warn",
  batched: "ai",
  posted: "ok",
  dismissed: "idle",
};

// ---------------------------------------------------------------- hygiene alerts

export const ALERT_KIND_LABEL: Record<HygieneKind, string> = {
  duplicate_charge: "Duplicate charge",
  voided_but_cleared: "Voided in QBO, cleared at the bank",
  self_coded_ach: "Bank account coded to itself",
  card_payment_as_expense: "Card payment booked as an expense",
  feed_error: "Bank feed error",
  commingling: "Commingling",
  label_advance_as_income: "Label advance booked as income",
  loan_split_mismatch: "Loan split mismatch",
  closed_period_drift: "Closed-period drift",
  ocr_ambiguity: "OCR ambiguity",
};

export const SEVERITY_TONE: Record<HygieneAlert["severity"], Tone> = { critical: "bad", warn: "warn", info: "idle" };

export interface AlertCite {
  /** "Statement line 14" or "QBO row TD-2051". */
  label: string;
  /** Grid row to jump to on the tie-out page, when the cited row is on it. */
  rowKey: string | null;
}

export interface AlertView {
  id: ID;
  kind: HygieneKind;
  severity: HygieneAlert["severity"];
  status: HygieneAlert["status"];
  title: string;
  detail: string;
  resolved_note: string | null;
  amount_cents: number | null;
  /** When the alert was raised, already formatted. */
  raised: string;
  /** Entity, account and month, shown when the alert is listed outside its own tie-out page. */
  context: string | null;
  /** Month label when the alert belongs to a different month than the page it is shown on. */
  otherMonth: string | null;
  /** The tie-out page the alert belongs to, when it is not the current page. */
  href: string | null;
  cites: AlertCite[];
}

const STATUS_ORDER: Record<HygieneAlert["status"], number> = { open: 0, acknowledged: 1, resolved: 2 };
const SEVERITY_ORDER: Record<HygieneAlert["severity"], number> = { critical: 0, warn: 1, info: 2 };

/** Open first, then acknowledged, then resolved. Critical before warnings inside each. */
export function sortAlerts<T extends Pick<HygieneAlert, "status" | "severity" | "title">>(alerts: T[]): T[] {
  return [...alerts].sort(
    (a, b) =>
      STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      a.title.localeCompare(b.title),
  );
}

// ---------------------------------------------------------------- run results

export interface RunSummary {
  matched: number;
  amount_mismatch: number;
  missing: number;
  qbo_only: number;
  unexplained_cents: number;
  new_holds: number;
}

/** "13 matched, 1 amount mismatch, 19 missing from QBO, 2 in QBO only. Unexplained $0.00." */
export function runSentence(r: RunSummary): string {
  const parts = [`${r.matched} matched`];
  if (r.amount_mismatch > 0) parts.push(`${r.amount_mismatch} amount ${r.amount_mismatch === 1 ? "mismatch" : "mismatches"}`);
  parts.push(`${r.missing} missing from QBO`, `${r.qbo_only} in QBO only`);
  return `${parts.join(", ")}. Unexplained ${formatUsd(r.unexplained_cents)}.${r.new_holds > 0 ? ` ${plural(r.new_holds, "new hold")}.` : ""}`;
}

/** What "Check closed months for changes" reports back. */
export interface DriftView {
  /** Verified months whose QBO register is on file and was compared. */
  checked: number;
  drifted: number;
  /** New alerts raised by this check. */
  raised: number;
  /** Verified months with no QBO register on file, so nothing to compare. */
  notComparable: number;
  summary: string;
  months: { label: string; raised: boolean; accountPeriodId: ID }[];
}

// ---------------------------------------------------------------- Claude results

export interface Lead {
  title: string;
  reasoning: string;
  /** Citations that exist on this page: "Statement line 14", "QBO row TD-2051". */
  refs: string[];
  check: string;
  would_explain_cents: number | null;
}

export interface LeadsView {
  leads: Lead[];
  cannot_tell: string;
  model: string;
  /** The unexplained amount the leads were asked about. */
  unexplained_cents: number;
}

/** A classification job, trimmed to what the progress bar needs. */
export interface JobView {
  id: ID;
  status: "queued" | "running" | "done" | "failed";
  total: number;
  done: number;
  error: string | null;
}
