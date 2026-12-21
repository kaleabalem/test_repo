import "server-only";

import type { Store } from "@/lib/db";
import type {
  Account,
  AccountPeriod,
  Entity,
  HoldItem,
  HygieneAlert,
  ID,
  QboTransaction,
  ReconciliationMatch,
  StatementLine,
} from "@/lib/db/types";
import { buildWaterfall, type Waterfall } from "@/lib/engine/tieout";
import { formatDate, maskAccount, periodLabel, plural, redactSensitive, todayISO } from "@/lib/format";
import type { InvestigationRow } from "@/lib/llm/investigate";

import type { AlertCite, AlertView, GridRow, GridTxn, RowKind } from "./model";

// ---------------------------------------------------------------- one account and month

export interface TieoutData {
  ap: AccountPeriod;
  account: Account;
  entity: Entity;
  lines: StatementLine[];
  /** QBO rows of the account and month, plus earlier outstanding rows the stored tie-out refers to. */
  txns: QboTransaction[];
  matches: ReconciliationMatch[];
  /** Recomputed from the stored matches and the balances on file. */
  waterfall: Waterfall;
}

/**
 * Everything the tie-out workspace needs for a single account period, and
 * nothing else: its statement lines, its QBO rows and its stored matches.
 */
export async function loadTieoutData(store: Store, accountPeriodId: ID): Promise<TieoutData | null> {
  const ap = await store.get("account_periods", accountPeriodId);
  if (!ap) return null;
  const account = await store.get("accounts", ap.account_id);
  const entity = account ? await store.get("entities", account.entity_id) : null;
  if (!account || !entity) return null;

  const [lines, periodTxns, matches] = await Promise.all([
    store.list("statement_lines", { where: { account_id: account.id, period: ap.period }, orderBy: "line_no" }),
    store.list("qbo_transactions", { where: { account_id: account.id, period: ap.period } }),
    store.list("reconciliation_matches", { where: { account_period_id: ap.id } }),
  ]);

  // Outstanding items from earlier months (uncleared checks, ACH in transit) that the tie-out pulled in.
  const have = new Set(periodTxns.map((t) => t.id));
  const earlierIds = [
    ...new Set(matches.map((m) => m.qbo_transaction_id).filter((id): id is ID => id !== null && !have.has(id))),
  ];
  const earlier = earlierIds.length > 0 ? await store.list("qbo_transactions", { where: { id: earlierIds } }) : [];
  const txns = [...periodTxns, ...earlier];

  return { ap, account, entity, lines, txns, matches, waterfall: buildWaterfall(ap, lines, txns, matches) };
}

export const lineRef = (l: Pick<StatementLine, "line_no">) => `Statement line ${l.line_no}`;
export const qboRef = (t: Pick<QboTransaction, "row_ref">) => `QBO row ${t.row_ref}`;
export const lineKey = (id: ID) => `line:${id}`;
export const txnKey = (id: ID) => `txn:${id}`;

function toGridTxn(t: QboTransaction): GridTxn {
  return {
    id: t.id,
    row_ref: t.row_ref,
    date: t.txn_date,
    text: redactSensitive([t.payee, t.memo].filter(Boolean).join(" · ")) || t.txn_type,
    meta: `${t.txn_type}${t.doc_num ? ` #${t.doc_num}` : ""}${t.category ? ` · ${t.category}` : ""}`,
    amount_cents: t.amount_cents,
    is_voided: t.is_voided,
    uncleared: t.cleared_status === "uncleared",
  };
}

export interface Grid {
  rows: GridRow[];
  /** Why the stored result no longer reflects what is on file. Empty when it is current. */
  stale: string[];
}

/**
 * Statement lines and QBO rows aligned row by row through the stored matches.
 * Rows on file that the stored result does not cover are listed too, so nothing
 * is hidden, and they are reported as a reason to re-run.
 */
export function buildGrid(data: TieoutData, holds: HoldItem[]): Grid {
  const { ap, lines, txns, matches, waterfall } = data;
  const run = ap.tieout_run_at !== null;
  const cutoff = ap.feed_cutoff_date;
  const lineById = new Map(lines.map((l) => [l.id, l]));
  const txnById = new Map(txns.map((t) => [t.id, t]));
  const holdByLine = new Map(holds.filter((h) => h.statement_line_id).map((h) => [h.statement_line_id!, h]));
  const usedLine = new Set<ID>();
  const usedTxn = new Set<ID>();
  const rows: GridRow[] = [];
  let gone = 0;
  let wrongGroup = 0;

  const gridLine = (l: StatementLine) => {
    const hold = holdByLine.get(l.id);
    return {
      id: l.id,
      line_no: l.line_no,
      date: l.posted_date,
      description: redactSensitive(l.description),
      amount_cents: l.amount_cents,
      ocr_flag: l.ocr_flag,
      ocr_note: l.ocr_flag ? (l.ocr_note ?? "A digit or date was unclear in the PDF.") : null,
      hold: hold ? { id: hold.id, status: hold.status } : null,
    };
  };
  const sortKey = (l: StatementLine | null, t: QboTransaction | null) =>
    l ? `${l.posted_date}|${String(l.line_no).padStart(7, "0")}` : `${t!.txn_date}|9999999|${t!.row_ref}`;

  for (const m of matches) {
    const l = m.statement_line_id ? (lineById.get(m.statement_line_id) ?? null) : null;
    const t = m.qbo_transaction_id ? (txnById.get(m.qbo_transaction_id) ?? null) : null;
    const lostSide = (m.statement_line_id !== null && !l) || (m.qbo_transaction_id !== null && !t);
    if (lostSide) gone += 1;
    if (!l && !t) continue;
    if (l) usedLine.add(l.id);
    if (t) usedTxn.add(t.id);

    let kind: RowKind;
    let note = m.note;
    if (lostSide) {
      kind = "unpaired";
      note = "The row this was paired with is no longer on file.";
    } else if (l && t) {
      kind = m.discrepancy === "amount_mismatch" ? "mismatch" : "matched";
    } else if (l) {
      kind = m.discrepancy === "missing_after_cutoff" ? "missing_after" : "missing_before";
      const after = cutoff !== null && l.posted_date > cutoff;
      if ((kind === "missing_after") !== after) wrongGroup += 1;
    } else {
      kind = "qbo_only";
    }
    rows.push({
      key: m.id,
      kind,
      match_type: m.match_type,
      days_apart: m.days_apart,
      variance_cents: m.variance_cents,
      note,
      line: l ? gridLine(l) : null,
      txn: t ? toGridTxn(t) : null,
      sort: sortKey(l, t),
    });
  }

  let newLines = 0;
  let newTxns = 0;
  for (const l of lines) {
    if (usedLine.has(l.id)) continue;
    newLines += 1;
    rows.push({
      key: lineKey(l.id),
      kind: "unpaired",
      match_type: null,
      days_apart: null,
      variance_cents: l.amount_cents,
      note: run ? "Not part of the last tie-out run." : null,
      line: gridLine(l),
      txn: null,
      sort: sortKey(l, null),
    });
  }
  for (const t of txns) {
    if (usedTxn.has(t.id)) continue;
    const afterEnd = ap.statement_end_date !== null && t.txn_date > ap.statement_end_date;
    const counted = !t.is_voided && !afterEnd;
    if (counted) newTxns += 1;
    rows.push({
      key: txnKey(t.id),
      kind: counted ? "unpaired" : "not_counted",
      match_type: null,
      days_apart: null,
      variance_cents: -t.amount_cents,
      note: t.is_voided
        ? "Voided in QBO. A void counts as zero in the register, so it is left out of the tie-out."
        : afterEnd
          ? `Dated after the statement end (${formatDate(ap.statement_end_date)}), so it is outside this tie-out.`
          : run
            ? "Not part of the last tie-out run."
            : null,
      line: null,
      txn: toGridTxn(t),
      sort: sortKey(null, t),
    });
  }
  rows.sort((a, b) => a.sort.localeCompare(b.sort));

  const stale: string[] = [];
  if (run) {
    if (newLines > 0) stale.push(`${plural(newLines, "statement line")} on file ${newLines === 1 ? "is" : "are"} not in the stored result`);
    if (newTxns > 0) stale.push(`${plural(newTxns, "QBO row")} on file ${newTxns === 1 ? "is" : "are"} not in the stored result`);
    if (gone > 0) stale.push(`${plural(gone, "paired row")} ${gone === 1 ? "is" : "are"} no longer on file`);
    if (wrongGroup > 0) {
      stale.push(`the feed cutoff changed, so ${plural(wrongGroup, "missing line")} ${wrongGroup === 1 ? "is" : "are"} in the wrong group`);
    }
    if (ap.unexplained_cents !== waterfall.unexplained_cents) stale.push("the balances on file changed since the last run");
  }
  return { rows, stale };
}

// ---------------------------------------------------------------- Claude inputs

/** Holds Claude can still improve. Mirrors the rule in the classify service. */
export function claudeCanImprove(h: HoldItem): boolean {
  return h.status === "open" && h.evidence_type !== "standing_rule" && h.source !== "claude" && h.statement_line_id !== null;
}

const MAX_INVESTIGATION_ROWS = 250;

/**
 * The rows behind an unexplained amount: every unmatched and mismatched line on
 * either side, plus voided QBO rows, each under the same citation the page shows.
 */
export function buildInvestigationRows(data: TieoutData): InvestigationRow[] {
  const lineById = new Map(data.lines.map((l) => [l.id, l]));
  const txnById = new Map(data.txns.map((t) => [t.id, t]));
  const rows: InvestigationRow[] = [];
  const stmt = (l: StatementLine, note: string | null): InvestigationRow => ({
    ref: lineRef(l),
    side: "statement",
    date: l.posted_date,
    amount_cents: l.amount_cents,
    text: redactSensitive(l.description),
    note,
  });
  const qbo = (t: QboTransaction, note: string | null): InvestigationRow => ({
    ref: qboRef(t),
    side: "qbo",
    date: t.txn_date,
    amount_cents: t.amount_cents,
    text: redactSensitive([t.txn_type, t.payee, t.memo, t.category ? `category ${t.category}` : null].filter(Boolean).join(" | ")),
    note,
  });
  for (const m of data.matches) {
    if (!m.discrepancy) continue;
    const l = m.statement_line_id ? lineById.get(m.statement_line_id) : undefined;
    const t = m.qbo_transaction_id ? txnById.get(m.qbo_transaction_id) : undefined;
    if (l) rows.push(stmt(l, m.note));
    if (t) rows.push(qbo(t, m.note));
  }
  const cited = new Set(rows.map((r) => r.ref));
  for (const t of data.txns) {
    if (t.is_voided && !cited.has(qboRef(t))) rows.push(qbo(t, "Voided in QBO."));
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date)).slice(0, MAX_INVESTIGATION_ROWS);
}

// ---------------------------------------------------------------- alerts

export function formatDay(ts: string, timezone: string): string {
  return formatDate(todayISO(timezone, new Date(ts)), { year: true });
}

/** "Dec 11, 3:45 PM" in the practice's timezone. */
export function formatWhen(ts: string | null, timezone: string): string {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-US", { timeZone: timezone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(d);
}

export interface CitedRows {
  lineById: Map<ID, Pick<StatementLine, "id" | "line_no">>;
  txnById: Map<ID, Pick<QboTransaction, "id" | "row_ref">>;
}

/** The statement lines and QBO rows a set of alerts cites, reusing rows that are already loaded. */
export async function loadCitedRows(
  store: Store,
  alerts: HygieneAlert[],
  known: { lines?: StatementLine[]; txns?: QboTransaction[] } = {},
): Promise<CitedRows> {
  const lineById = new Map<ID, Pick<StatementLine, "id" | "line_no">>((known.lines ?? []).map((l) => [l.id, l]));
  const txnById = new Map<ID, Pick<QboTransaction, "id" | "row_ref">>((known.txns ?? []).map((t) => [t.id, t]));
  const needLines = [...new Set(alerts.flatMap((a) => a.statement_line_ids).filter((id) => !lineById.has(id)))];
  const needTxns = [...new Set(alerts.flatMap((a) => a.qbo_transaction_ids).filter((id) => !txnById.has(id)))];
  const [lines, txns] = await Promise.all([
    needLines.length > 0 ? store.list("statement_lines", { where: { id: needLines } }) : Promise.resolve([]),
    needTxns.length > 0 ? store.list("qbo_transactions", { where: { id: needTxns } }) : Promise.resolve([]),
  ]);
  for (const l of lines) lineById.set(l.id, l);
  for (const t of txns) txnById.set(t.id, t);
  return { lineById, txnById };
}

export function toAlertView(
  alert: HygieneAlert,
  cited: CitedRows,
  opts: {
    timezone: string;
    /** Keys of the rows on the page the alert is shown on, so a citation can jump to its row. */
    rowKeys?: Set<string>;
    context?: string | null;
    otherMonth?: string | null;
    href?: string | null;
  },
): AlertView {
  const cites: AlertCite[] = [];
  const jump = (key: string) => (opts.rowKeys?.has(key) ? key : null);
  for (const id of alert.statement_line_ids) {
    const l = cited.lineById.get(id);
    if (l) cites.push({ label: lineRef(l), rowKey: jump(lineKey(l.id)) });
  }
  for (const id of alert.qbo_transaction_ids) {
    const t = cited.txnById.get(id);
    if (t) cites.push({ label: qboRef(t), rowKey: jump(txnKey(t.id)) });
  }
  return {
    id: alert.id,
    kind: alert.kind,
    severity: alert.severity,
    status: alert.status,
    title: alert.title,
    detail: alert.detail,
    resolved_note: alert.resolved_note,
    amount_cents: alert.amount_cents,
    raised: formatDay(alert.created_at, opts.timezone),
    context: opts.context ?? null,
    otherMonth: opts.otherMonth ?? null,
    href: opts.href ?? null,
    cites,
  };
}

/** "MV Touring · Main Checking ...1476 · Oct 2026" */
export function alertContext(alert: HygieneAlert, entity: Entity | undefined, account: Account | undefined): string {
  return [
    entity?.short_name,
    account ? `${account.name} ${maskAccount(account.account_mask)}` : "Entity level",
    alert.period ? periodLabel(alert.period) : null,
  ]
    .filter(Boolean)
    .join(" · ");
}
