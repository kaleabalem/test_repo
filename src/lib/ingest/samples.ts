/**
 * Sample upload files built from a dataset. Pure: returns file contents, writes nothing.
 *
 * `scripts/build-samples.ts` writes these into `samples/` from the demo seed so the
 * upload flow can be tried with realistic files. The layouts copy what a bank
 * download and the QuickBooks Online CSV exports look like: title rows, a blank
 * first column, indented group rows, "Total for" rows and a footer.
 *
 * The seed is fictional, so the files contain no real names. Account numbers
 * appear as last 4 only.
 */

import Papa from "papaparse";

import type {
  Account,
  AccountPeriod,
  CoaAccount,
  DocType,
  Entity,
  ISODate,
  Period,
  QboTransaction,
  ReportLine,
  StatementLine,
} from "@/lib/db/types";
import { addMonths, daysInMonth, periodBounds, statementCloseDate } from "@/lib/format";

export interface SampleSource {
  entities: Entity[];
  accounts: Account[];
  account_periods: AccountPeriod[];
  statement_lines: StatementLine[];
  qbo_transactions: QboTransaction[];
  report_lines: ReportLine[];
  coa_accounts: CoaAccount[];
}

export interface SampleFile {
  file_name: string;
  doc_type: DocType;
  /** What the file is and where to upload it. */
  about: string;
  content: string;
}

export interface SampleSet {
  entity: Entity;
  account: Account;
  period: Period;
  files: SampleFile[];
}

const MONTH_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MONTH_SHORT = MONTH_LONG.map((m) => m.slice(0, 3));
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const csv = (rows: (string | null)[][]) => `${Papa.unparse(rows.map((r) => r.map((c) => c ?? "")), { newline: "\n" })}\n`;

/** 1234567 becomes "12,345.67"; negatives carry a leading minus, as QBO exports them. */
function qboMoney(cents: number): string {
  const abs = Math.abs(cents);
  const text = `${Math.floor(abs / 100).toLocaleString("en-US")}.${String(abs % 100).padStart(2, "0")}`;
  return cents < 0 ? `-${text}` : text;
}
const qboTotal = (cents: number) => (cents < 0 ? `-$${qboMoney(-cents)}` : `$${qboMoney(cents)}`);
/** Bank downloads: plain decimals, no separators. */
const plain = (cents: number) => `${cents < 0 ? "-" : ""}${Math.floor(Math.abs(cents) / 100)}.${String(Math.abs(cents) % 100).padStart(2, "0")}`;
const usDate = (iso: ISODate) => `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`;
const slug = (s: string) => s.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

function footer(today: ISODate, basis: Entity["accounting_basis"]): string {
  const [y, m, d] = today.split("-").map(Number);
  const weekday = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${weekday}, ${MONTH_SHORT[m - 1]} ${d}, ${y} 09:00:00 AM GMT-5 - ${basis === "cash" ? "Cash" : "Accrual"} Basis`;
}

const effective = (t: Pick<QboTransaction, "amount_cents" | "is_voided">) => (t.is_voided ? 0 : t.amount_cents);

/** A bank statement download: summary rows, then Date, Description, Check Number, Debit, Credit, Balance. */
export function statementCsv(account: Account, ap: AccountPeriod, lines: StatementLine[]): string {
  const start = ap.statement_start_date ?? periodBounds(ap.period).start;
  const end = ap.statement_end_date ?? statementCloseDate(ap.period, account.statement_close_day);
  const rows: (string | null)[][] = [
    [account.institution],
    ["Account", `${account.name} ...${account.account_mask}`],
    ["Statement Period", `${usDate(start)} to ${usDate(end)}`],
  ];
  if (ap.opening_balance_cents !== null) rows.push(["Beginning Balance", plain(ap.opening_balance_cents)]);
  if (ap.ending_balance_cents !== null) rows.push(["Ending Balance", plain(ap.ending_balance_cents)]);
  rows.push([]);
  rows.push(["Date", "Description", "Check Number", "Debit", "Credit", "Balance"]);
  for (const l of [...lines].sort((a, b) => a.line_no - b.line_no)) {
    rows.push([
      usDate(l.posted_date),
      l.description,
      l.check_number,
      l.amount_cents < 0 ? plain(-l.amount_cents) : "",
      l.amount_cents >= 0 ? plain(l.amount_cents) : "",
      l.running_balance_cents === null ? "" : plain(l.running_balance_cents),
    ]);
  }
  return csv(rows);
}

/** QBO "Transaction Detail by Account" for one register, with a Clr column. */
export function transactionDetailCsv(entity: Entity, account: Account, ap: AccountPeriod, txns: QboTransaction[], today: ISODate): string {
  const liability = account.account_type === "credit_card" || account.account_type === "loan";
  const show = (cents: number) => qboMoney(liability ? -cents || 0 : cents);
  const end = ap.statement_end_date ?? statementCloseDate(ap.period, account.statement_close_day);
  const sorted = [...txns].sort((a, b) => a.txn_date.localeCompare(b.txn_date) || a.row_ref.localeCompare(b.row_ref, "en", { numeric: true }));
  const throughEnd = sorted.filter((t) => t.txn_date <= end).reduce((s, t) => s + effective(t), 0);
  // The register balance on file is as of the statement end date, so the beginning balance is that less the rows up to it.
  const beginning = (ap.qbo_balance_cents ?? ap.opening_balance_cents ?? 0) - throughEnd;
  const register = account.qbo_account_name ?? account.name;
  const [y, m] = ap.period.split("-").map(Number);
  const lastDay = sorted.length > 0 ? Number(sorted[sorted.length - 1].txn_date.slice(8, 10)) : daysInMonth(ap.period);

  const blank = (n: number) => Array.from({ length: n }, () => "");
  const rows: (string | null)[][] = [
    [entity.qbo_company_name ?? entity.name],
    ["Transaction Detail by Account"],
    [`${MONTH_LONG[m - 1]} 1-${Math.max(lastDay, Number(end.slice(8, 10)))}, ${y}`],
    [],
    ["", "Date", "Transaction Type", "Num", "Name", "Memo/Description", "Split", "Clr", "Amount", "Balance"],
    [register, ...blank(9)],
    ["   Beginning Balance", ...blank(8), show(beginning)],
  ];
  let balance = beginning;
  let total = 0;
  for (const t of sorted) {
    const amount = effective(t);
    balance += amount;
    total += amount;
    rows.push([
      "",
      usDate(t.txn_date),
      t.txn_type,
      t.doc_num,
      t.payee,
      t.is_voided ? "Voided" : t.memo,
      t.splits && t.splits.length > 1 ? "-Split-" : t.category,
      t.cleared_status === "reconciled" ? "R" : t.cleared_status === "cleared" ? "C" : "",
      show(amount),
      show(balance),
    ]);
  }
  rows.push([`Total for ${register}`, ...blank(7), qboTotal(liability ? -total || 0 : total), ""]);
  rows.push([]);
  rows.push([footer(today, entity.accounting_basis)]);
  return csv(rows);
}

const PNL_ORDER = ["Income", "Cost of Goods Sold", "Expenses", "Other Income", "Other Expenses"];

/** QBO "Profit and Loss" with a month column and a year to date column. */
export function profitAndLossCsv(entity: Entity, period: Period, lines: ReportLine[], today: ISODate): string {
  const [y, m] = period.split("-").map(Number);
  const hasYtd = lines.some((l) => l.ytd_cents !== null);
  const head = ["", `${MONTH_SHORT[m - 1]} ${y}`];
  if (hasYtd) head.push(`Jan - ${MONTH_SHORT[m - 1]} ${y} (YTD)`);
  const pad = (cells: string[]) => (hasYtd ? cells : cells.slice(0, 2));
  const rows: (string | null)[][] = [[entity.qbo_company_name ?? entity.name], ["Profit and Loss"], [`${MONTH_LONG[m - 1]} ${y}`], [], head];

  const sum = (section: string, field: "amount_cents" | "ytd_cents") =>
    lines.filter((l) => l.section === section).reduce((s, l) => s + (l[field] ?? 0), 0);
  const writeSection = (section: string) => {
    const own = lines.filter((l) => l.section === section).sort((a, b) => a.sort_order - b.sort_order);
    if (own.length === 0) return;
    rows.push(pad([section, "", ""]));
    for (const l of own) rows.push(pad([`   ${l.account_name}`, qboMoney(l.amount_cents), l.ytd_cents === null ? "" : qboMoney(l.ytd_cents)]));
    rows.push(pad([`   Total ${section}`, qboTotal(sum(section, "amount_cents")), qboTotal(sum(section, "ytd_cents"))]));
  };
  const computed = (label: string, fn: (field: "amount_cents" | "ytd_cents") => number) =>
    rows.push(pad([label, qboTotal(fn("amount_cents")), qboTotal(fn("ytd_cents"))]));

  writeSection("Income");
  writeSection("Cost of Goods Sold");
  computed("Gross Profit", (f) => sum("Income", f) - sum("Cost of Goods Sold", f));
  writeSection("Expenses");
  const operating = (f: "amount_cents" | "ytd_cents") => sum("Income", f) - sum("Cost of Goods Sold", f) - sum("Expenses", f);
  computed("Net Operating Income", operating);
  writeSection("Other Income");
  writeSection("Other Expenses");
  const other = (f: "amount_cents" | "ytd_cents") => sum("Other Income", f) - sum("Other Expenses", f);
  computed("Net Other Income", other);
  computed("Net Income", (f) => operating(f) + other(f));
  for (const l of lines) {
    if (!PNL_ORDER.includes(l.section)) throw new Error(`Unexpected P&L section "${l.section}" in the dataset.`);
  }
  rows.push([]);
  rows.push([footer(today, entity.accounting_basis)]);
  return csv(rows);
}

/** QBO "Balance Sheet" with its usual grouping: Current Assets, Bank Accounts, Credit Cards and so on. */
export function balanceSheetCsv(entity: Entity, period: Period, lines: ReportLine[], coa: CoaAccount[], today: ISODate): string {
  const [y, m] = period.split("-").map(Number);
  const typeOf = new Map(coa.map((c) => [c.name, c.account_type]));
  const rows: (string | null)[][] = [
    [entity.qbo_company_name ?? entity.name],
    ["Balance Sheet"],
    [`As of ${MONTH_LONG[m - 1]} ${daysInMonth(period)}, ${y}`],
    [],
    ["", "Total"],
  ];
  const ordered = [...lines].sort((a, b) => a.sort_order - b.sort_order);
  const of = (section: string) => ordered.filter((l) => l.section === section);
  const total = (ls: ReportLine[]) => ls.reduce((s, l) => s + l.amount_cents, 0);
  const indent = (depth: number, text: string) => `${"   ".repeat(depth)}${text}`;

  /** Lines of a section grouped by their chart of accounts type, in first-seen order. */
  const groups = (ls: ReportLine[], label: (type: string) => string) => {
    const out = new Map<string, ReportLine[]>();
    for (const l of ls) {
      const g = label(typeOf.get(l.account_name) ?? "");
      out.set(g, [...(out.get(g) ?? []), l]);
    }
    return out;
  };
  const writeGroups = (ls: ReportLine[], depth: number, label: (type: string) => string) => {
    for (const [name, members] of groups(ls, label)) {
      if (!name) {
        for (const l of members) rows.push([indent(depth, l.account_name), qboMoney(l.amount_cents)]);
        continue;
      }
      rows.push([indent(depth, name), ""]);
      for (const l of members) rows.push([indent(depth + 1, l.account_name), qboMoney(l.amount_cents)]);
      rows.push([indent(depth, `Total ${name}`), qboTotal(total(members))]);
    }
  };

  const assets = of("Assets");
  const current = assets.filter((l) => !/fixed|other assets/i.test(typeOf.get(l.account_name) ?? ""));
  const longTerm = assets.filter((l) => !current.includes(l));
  rows.push(["ASSETS", ""]);
  if (current.length > 0) {
    rows.push([indent(1, "Current Assets"), ""]);
    writeGroups(current, 2, (t) => (/bank/i.test(t) ? "Bank Accounts" : /receivable/i.test(t) ? "Accounts Receivable" : "Other Current Assets"));
    rows.push([indent(1, "Total Current Assets"), qboTotal(total(current))]);
  }
  writeGroups(longTerm, 1, (t) => (/fixed/i.test(t) ? "Fixed Assets" : "Other Assets"));
  rows.push(["TOTAL ASSETS", qboTotal(total(assets))]);

  const liabilities = of("Liabilities");
  const currentLiab = liabilities.filter((l) => !/long term/i.test(typeOf.get(l.account_name) ?? ""));
  const longLiab = liabilities.filter((l) => !currentLiab.includes(l));
  const equity = of("Equity");
  rows.push(["LIABILITIES AND EQUITY", ""]);
  rows.push([indent(1, "Liabilities"), ""]);
  if (currentLiab.length > 0) {
    rows.push([indent(2, "Current Liabilities"), ""]);
    writeGroups(currentLiab, 3, (t) => (/credit card/i.test(t) ? "Credit Cards" : /payable/i.test(t) ? "Accounts Payable" : "Other Current Liabilities"));
    rows.push([indent(2, "Total Current Liabilities"), qboTotal(total(currentLiab))]);
  }
  if (longLiab.length > 0) writeGroups(longLiab, 2, () => "Long-Term Liabilities");
  rows.push([indent(1, "Total Liabilities"), qboTotal(total(liabilities))]);
  rows.push([indent(1, "Equity"), ""]);
  for (const l of equity) rows.push([indent(2, l.account_name), qboMoney(l.amount_cents)]);
  rows.push([indent(1, "Total Equity"), qboTotal(total(equity))]);
  rows.push(["TOTAL LIABILITIES AND EQUITY", qboTotal(total(liabilities) + total(equity))]);
  rows.push([]);
  rows.push([footer(today, entity.accounting_basis)]);
  return csv(rows);
}

/** QBO "Account List". */
export function accountListCsv(entity: Entity, coa: CoaAccount[], today: ISODate): string {
  const rows: (string | null)[][] = [[entity.qbo_company_name ?? entity.name], ["Account List"], [], ["Account #", "Account", "Type", "Detail Type"]];
  for (const c of coa) rows.push([c.number, c.name, c.account_type, c.detail_type]);
  rows.push([]);
  rows.push([footer(today, entity.accounting_basis)]);
  return csv(rows);
}

/**
 * The five sample files for one account and month of a dataset: a bank statement,
 * the QBO register for the same account, and the entity's P&L, balance sheet and
 * account list.
 */
export function buildSampleSet(
  ds: SampleSource,
  opts: { entityName: string; accountName: string; period: Period; today: ISODate },
): SampleSet {
  const entity = ds.entities.find((e) => e.name === opts.entityName);
  if (!entity) throw new Error(`Entity "${opts.entityName}" is not in the dataset.`);
  const account = ds.accounts.find((a) => a.entity_id === entity.id && a.name === opts.accountName);
  if (!account) throw new Error(`Account "${opts.accountName}" is not in ${entity.name}.`);
  const ap = ds.account_periods.find((p) => p.account_id === account.id && p.period === opts.period);
  if (!ap) throw new Error(`${account.name} has no ${opts.period} period in the dataset.`);

  const lines = ds.statement_lines.filter((l) => l.account_id === account.id && l.period === opts.period);
  const txns = ds.qbo_transactions.filter((t) => t.account_id === account.id && t.period === opts.period);
  const reports = ds.report_lines.filter((l) => l.entity_id === entity.id && l.period === opts.period);
  const coa = ds.coa_accounts.filter((c) => c.entity_id === entity.id);
  const stem = `${slug(entity.name)}_${slug(account.name)}-${account.account_mask}_${opts.period}`;
  const entityStem = `${slug(entity.name)}_${opts.period}`;
  const next = addMonths(opts.period, 1);

  const files: SampleFile[] = [
    {
      file_name: `${stem}_bank-statement.csv`,
      doc_type: account.account_type === "credit_card" ? "card_statement" : "bank_statement",
      about: `Bank statement download for ${account.name} ...${account.account_mask}, ${opts.period}: ${lines.length} lines with a running balance.`,
      content: statementCsv(account, ap, lines),
    },
    {
      file_name: `${stem}_qbo-transaction-detail.csv`,
      doc_type: "qbo_transaction_detail",
      about: `QBO Transaction Detail by Account for the same register and month: ${txns.length} rows. A voided row shows 0.00, as QBO exports it.`,
      content: transactionDetailCsv(entity, account, ap, txns, opts.today),
    },
    {
      file_name: `${entityStem}_qbo-profit-and-loss.csv`,
      doc_type: "qbo_pnl",
      about: `QBO Profit and Loss for ${entity.name}, ${opts.period}, with a year to date column.`,
      content: profitAndLossCsv(entity, opts.period, reports.filter((l) => l.report === "pnl"), opts.today),
    },
    {
      file_name: `${entityStem}_qbo-balance-sheet.csv`,
      doc_type: "qbo_balance_sheet",
      about: `QBO Balance Sheet for ${entity.name} as of the end of ${opts.period}.`,
      content: balanceSheetCsv(entity, opts.period, reports.filter((l) => l.report === "balance_sheet"), coa, opts.today),
    },
    {
      file_name: `${slug(entity.name)}_qbo-account-list.csv`,
      doc_type: "qbo_account_list",
      about: `QBO Account List (chart of accounts) for ${entity.name}. Not tied to a month; ${next} and later use it too.`,
      content: accountListCsv(entity, coa, opts.today),
    },
  ];
  return { entity, account, period: opts.period, files };
}
