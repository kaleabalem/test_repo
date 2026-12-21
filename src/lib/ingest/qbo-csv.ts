/**
 * QuickBooks Online export parsers (CSV). Pure.
 *
 * Registers: "Transaction Detail by Account" and "Transaction List by Date".
 * Reports:   "Profit and Loss" and "Balance Sheet".
 * Lists:     "Account List".
 *
 * Register amounts are stored signed by their effect on the account balance, the
 * same convention as statement lines, so the two sides can be compared directly:
 *
 *   bank accounts          QBO shows deposits positive and payments negative, with a
 *                          positive balance. Kept as shown.
 *   credit cards, loans    QBO shows charges positive and payments negative, with
 *                          what is owed as a positive balance. Amounts and balances
 *                          are negated, so a charge is negative and money owed is a
 *                          negative balance.
 *   Debit and Credit       When the export has Debit and Credit columns instead of
 *   columns                Amount, amount = debit minus credit for every account type.
 *
 * Every row keeps the number of the file row it was read from. Nothing is netted
 * and no balance is computed that the export does not support.
 */

import type { AccountType, ISODate, Period } from "@/lib/db/types";
import { periodOf } from "@/lib/format";

import { cell, findColumn, isBlankRow, lastMoneyCell, money, normHeader, note, ParseError, parseDate, readRows, review, type ParseIssue } from "./csv";

const usd = (cents: number) => {
  const abs = Math.abs(cents);
  const text = `${Math.floor(abs / 100).toLocaleString("en-US")}.${String(abs % 100).padStart(2, "0")}`;
  return cents < 0 ? `(${text})` : text;
};

const normName = (s: string) =>
  s
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

interface Titles {
  company: string | null;
  title: string | null;
  range_label: string | null;
}

function readTitles(rows: string[][], headerIndex: number): Titles {
  const lines: string[] = [];
  for (let i = 0; i < headerIndex; i++) {
    const text = rows[i].map((c) => c.trim()).filter(Boolean);
    if (text.length === 1) lines.push(text[0]);
  }
  return { company: lines[0] ?? null, title: lines[1] ?? null, range_label: lines[2] ?? null };
}

// ================================================================ registers

export interface ParsedQboRow {
  /** 1-based row of the uploaded file. */
  source_row: number;
  /** Citeable reference: TD-<last 4>-<YYMMDD>-<Num, or the row's position among that day's rows without a Num>. */
  row_ref: string;
  txn_date: ISODate;
  txn_type: string;
  doc_num: string | null;
  payee: string | null;
  memo: string | null;
  /** The Split column: the other side of the entry. Null when QBO shows -Split-. */
  category: string | null;
  amount_cents: number;
  /** Register balance after this row, when the export has a Balance column. */
  balance_cents: number | null;
  cleared_status: "cleared" | "reconciled" | "uncleared";
  is_voided: boolean;
}

export interface ParsedRegister {
  kind: "detail" | "list";
  company: string | null;
  title: string | null;
  range_label: string | null;
  /** The register (account group) that was read. Null for Transaction List exports. */
  group_name: string | null;
  other_groups: string[];
  rows: ParsedQboRow[];
  beginning_balance_cents: number | null;
  /** Balance after the last row. Null when the export does not carry one. */
  ending_balance_cents: number | null;
  has_balance_column: boolean;
  first_date: ISODate | null;
  last_date: ISODate | null;
  issues: ParseIssue[];
}

export interface RegisterOptions {
  kind: "detail" | "list";
  accountType: AccountType;
  /** Names this account goes by: the QBO account name first, then the name used in the app. */
  accountNames: string[];
  /** Last 4 of the account. */
  accountMask: string;
  /** True when a QBO account name is on file. A register under another name is then rejected instead of assumed. */
  strictName: boolean;
}

const isLiability = (t: AccountType) => t === "credit_card" || t === "loan";

function matchesAccount(name: string, opts: RegisterOptions): boolean {
  const full = normName(name);
  const leaf = normName(name.split(":").pop() ?? name);
  for (const candidate of opts.accountNames) {
    const c = normName(candidate);
    if (c && (full === c || leaf === c)) return true;
  }
  const mask = opts.accountMask.replace(/\D/g, "");
  return mask.length === 4 && new RegExp(`(^| )${mask}( |$)`).test(full);
}

interface RegisterColumns {
  header: number;
  date: number;
  type: number | null;
  num: number | null;
  name: number | null;
  memo: number | null;
  split: number | null;
  amount: number | null;
  debit: number | null;
  credit: number | null;
  balance: number | null;
  clr: number | null;
  account: number | null;
  posting: number | null;
}

function findRegisterHeader(rows: string[][]): RegisterColumns | null {
  const limit = Math.min(rows.length, 40);
  for (let i = 0; i < limit; i++) {
    const h = rows[i].map(normHeader);
    const date = findColumn(h, ["date", "transaction date"]);
    const type = findColumn(h, ["transaction type", "type"]);
    const amount = findColumn(h, ["amount"]);
    const debit = findColumn(h, ["debit"]);
    const credit = findColumn(h, ["credit"]);
    if (date === null || type === null || (amount === null && (debit === null || credit === null))) continue;
    return {
      header: i,
      date,
      type,
      num: findColumn(h, ["num", "no", "ref no", "doc num"]),
      name: findColumn(h, ["name", "payee", "vendor", "customer"]),
      memo: findColumn(h, ["memo description", "memo", "description"]),
      split: findColumn(h, ["split", "split account"]),
      amount,
      debit,
      credit,
      balance: findColumn(h, ["balance"]),
      clr: findColumn(h, ["clr", "cleared", "reconciliation status"]),
      account: findColumn(h, ["account", "distribution account", "account name"]),
      posting: findColumn(h, ["posting", "posting y n"]),
    };
  }
  return null;
}

interface Group {
  name: string;
  beginning: number | null;
  total: number | null;
  rows: Omit<ParsedQboRow, "row_ref">[];
}

function clearedStatus(text: string, hasColumn: boolean): ParsedQboRow["cleared_status"] {
  if (!hasColumn) return "cleared";
  const t = text.trim().toLowerCase();
  if (t === "r" || t.startsWith("reconciled")) return "reconciled";
  if (t === "c" || t.startsWith("cleared")) return "cleared";
  return "uncleared";
}

function assignRefs(rows: Omit<ParsedQboRow, "row_ref">[], prefix: string): ParsedQboRow[] {
  const used = new Set<string>();
  const perDay = new Map<string, number>();
  return rows.map((r) => {
    const day = r.txn_date.slice(2).replace(/-/g, "");
    const num = (r.doc_num ?? "").replace(/[^A-Za-z0-9]/g, "").slice(0, 10);
    let tail: string;
    if (num) tail = num;
    else {
      const n = (perDay.get(day) ?? 0) + 1;
      perDay.set(day, n);
      tail = String(n).padStart(2, "0");
    }
    let ref = `${prefix}-${day}-${tail}`;
    for (let k = 2; used.has(ref); k++) ref = `${prefix}-${day}-${tail}-${k}`;
    used.add(ref);
    return { ...r, row_ref: ref };
  });
}

export function parseQboRegister(text: string, opts: RegisterOptions): ParsedRegister {
  const rows = readRows(text);
  const cols = findRegisterHeader(rows);
  if (!cols) {
    throw new ParseError(
      'Could not find the column headers. A QBO register export needs Date, Transaction Type and Amount columns. Export "Transaction Detail by Account" to CSV from QBO.',
    );
  }
  const titles = readTitles(rows, cols.header);
  const issues: ParseIssue[] = [];
  const liability = isLiability(opts.accountType);
  const flip = liability ? -1 : 1;
  const hasClr = cols.clr !== null;
  const mask = opts.accountMask.replace(/\D/g, "") || "0000";
  const prefix = `${opts.kind === "detail" ? "TD" : "TL"}-${mask}`;

  const readRow = (row: string[], rowNo: number, date: ISODate): Omit<ParsedQboRow, "row_ref"> | null => {
    let amount = money(cell(row, cols.amount));
    if (amount !== null) amount = flip * amount || 0;
    else if (cols.debit !== null && cols.credit !== null) {
      const debit = money(cell(row, cols.debit));
      const credit = money(cell(row, cols.credit));
      if (debit !== null || credit !== null) amount = Math.abs(debit ?? 0) - Math.abs(credit ?? 0);
    }
    if (amount === null) {
      issues.push(review(`File row ${rowNo} (${date}) has no readable amount. The row was not imported.`));
      return null;
    }
    const memo = cell(row, cols.memo) || null;
    const payee = cell(row, cols.name) || null;
    const split = cell(row, cols.split);
    const balance = money(cell(row, cols.balance));
    return {
      source_row: rowNo,
      txn_date: date,
      txn_type: cell(row, cols.type) || "Other",
      doc_num: cell(row, cols.num) || null,
      payee,
      memo,
      category: !split || /^-?\s*split\s*-?$/i.test(split) ? null : split,
      amount_cents: amount,
      balance_cents: balance === null ? null : flip * balance || 0,
      cleared_status: clearedStatus(cell(row, cols.clr), hasClr),
      is_voided: amount === 0 && /\bvoid(ed)?\b/i.test(`${memo ?? ""} ${payee ?? ""}`),
    };
  };

  let group: Group;
  let otherGroups: string[] = [];

  if (opts.kind === "list") {
    if (cols.account === null) {
      throw new ParseError(
        'This Transaction List has no Account column, so its rows cannot be tied to one account. Add the Account column in QBO, or export "Transaction Detail by Account".',
      );
    }
    group = { name: "", beginning: null, total: null, rows: [] };
    let splitOnly = 0;
    let nonPosting = 0;
    const others = new Set<string>();
    for (let i = cols.header + 1; i < rows.length; i++) {
      const row = rows[i];
      if (isBlankRow(row)) continue;
      const date = parseDate(cell(row, cols.date));
      if (!date) continue;
      const account = cell(row, cols.account);
      if (!matchesAccount(account, opts)) {
        if (matchesAccount(cell(row, cols.split), opts)) splitOnly++;
        else if (account) others.add(account);
        continue;
      }
      if (/^(no|n|false)$/i.test(cell(row, cols.posting))) {
        nonPosting++;
        continue;
      }
      const parsed = readRow(row, i + 1, date);
      if (parsed) group.rows.push(parsed);
    }
    otherGroups = [...others];
    if (group.rows.length === 0 && splitOnly === 0) {
      throw new ParseError(
        `No rows in this Transaction List are for ${opts.accountNames[0] ?? "the selected account"}. Accounts in the file: ${otherGroups.slice(0, 6).join(", ") || "none"}.`,
      );
    }
    issues.push(
      review(
        "A Transaction List by Date carries no register balance, so the QBO balance was not set. Upload Transaction Detail by Account for this account to tie out.",
      ),
    );
    if (splitOnly > 0) {
      issues.push(
        review(
          `${splitOnly} ${splitOnly === 1 ? "row lists" : "rows list"} this account only in the Split column (the other side of a transfer or payment) and ${splitOnly === 1 ? "was" : "were"} not imported. Transaction Detail by Account shows them from this account's side.`,
        ),
      );
    }
    if (nonPosting > 0) issues.push(note(`${nonPosting} non-posting ${nonPosting === 1 ? "row was" : "rows were"} skipped.`));
  } else {
    const groups: Group[] = [];
    let current: Group | null = null;
    for (let i = cols.header + 1; i < rows.length; i++) {
      const row = rows[i];
      if (isBlankRow(row)) continue;
      const date = parseDate(cell(row, cols.date));
      if (date) {
        if (!current) {
          current = { name: "", beginning: null, total: null, rows: [] };
          groups.push(current);
        }
        const parsed = readRow(row, i + 1, date);
        if (parsed) current.rows.push(parsed);
        continue;
      }
      const labelIndex = row.findIndex((c) => c.trim());
      const label = row[labelIndex].trim();
      if (/^total\b/i.test(label)) {
        if (current) current.total = lastMoneyCell(row, [labelIndex]);
        current = null;
        continue;
      }
      if (/^beginning balance\b/i.test(label)) {
        if (!current) {
          current = { name: "", beginning: null, total: null, rows: [] };
          groups.push(current);
        }
        const value = money(cell(row, cols.balance)) ?? lastMoneyCell(row, [labelIndex]);
        current.beginning = value === null ? null : flip * value || 0;
        continue;
      }
      const others = row.filter((c, idx) => idx !== labelIndex && c.trim());
      if (others.length === 0) {
        current = { name: label, beginning: null, total: null, rows: [] };
        groups.push(current);
      }
    }
    const live = groups.filter((g) => g.rows.length > 0 || g.beginning !== null);
    if (live.length === 0) throw new ParseError("No transactions were found in this export.");
    const matched = live.filter((g) => g.name && matchesAccount(g.name, opts));
    if (matched.length > 1) {
      throw new ParseError(
        `More than one register in this export matches the account: ${matched.map((g) => g.name).join(", ")}. Export the one account on its own.`,
      );
    }
    if (matched.length === 1) {
      group = matched[0];
    } else if (live.length === 1 && (!opts.strictName || !live[0].name)) {
      group = live[0];
      issues.push(
        review(
          group.name
            ? `The export's register is named "${group.name}", which is not a name on file for this account. It was imported because it is the only register in the file: confirm it is the right account.`
            : "The export does not name its register, so it could not be checked against the selected account. Confirm it is the right account.",
        ),
      );
    } else {
      const names = live.map((g) => g.name || "(unnamed)").slice(0, 8).join(", ");
      throw new ParseError(
        `This export is for ${names}. The selected account is "${opts.accountNames[0] ?? "unnamed"}" (...${mask}). Pick the matching account, or export that account's register from QBO.`,
      );
    }
    otherGroups = live.filter((g) => g !== group).map((g) => g.name || "(unnamed)");
    if (otherGroups.length > 0) {
      issues.push(
        note(
          `${otherGroups.length} other ${otherGroups.length === 1 ? "register" : "registers"} in the file ${otherGroups.length === 1 ? "was" : "were"} not imported: ${otherGroups.slice(0, 6).join(", ")}.`,
        ),
      );
    }
  }

  const parsed = assignRefs(group.rows, prefix);
  const hasBalance = cols.balance !== null && parsed.some((r) => r.balance_cents !== null);

  // The export's own arithmetic: each balance must follow from the row above, and the group total must match.
  if (hasBalance) {
    let prev = group.beginning;
    let breaks = 0;
    for (const r of parsed) {
      if (r.balance_cents !== null && prev !== null && r.balance_cents - prev !== r.amount_cents) {
        breaks++;
        if (breaks <= 5) {
          issues.push(review(`QBO row ${r.row_ref} (file row ${r.source_row}): the balance does not follow from the row above, off by ${usd(r.balance_cents - prev - r.amount_cents)}.`));
        }
      }
      prev = r.balance_cents ?? (prev === null ? null : prev + r.amount_cents);
    }
    if (breaks > 5) issues.push(review(`${breaks - 5} more rows have a balance that does not follow from the row above.`));
  }
  const sum = parsed.reduce((t, r) => t + r.amount_cents, 0);
  if (group.total !== null && flip * group.total !== sum) {
    issues.push(review(`The export's total for this register is ${usd(flip * group.total)} but its rows add up to ${usd(sum)}.`));
  }
  const splitRows = group.rows.filter((r) => r.category === null).length;
  if (splitRows > 0 && cols.split !== null) {
    issues.push(note(`${splitRows} ${splitRows === 1 ? "row has" : "rows have"} no single category in the export (blank or -Split-), so the category was left blank.`));
  }

  const lastRow = parsed[parsed.length - 1];
  let ending: number | null = null;
  if (opts.kind === "detail") {
    if (lastRow?.balance_cents !== null && lastRow?.balance_cents !== undefined) ending = lastRow.balance_cents;
    else if (group.beginning !== null) ending = group.beginning + sum;
  }
  const dates = parsed.map((r) => r.txn_date).sort();
  return {
    kind: opts.kind,
    ...titles,
    group_name: opts.kind === "detail" ? group.name || null : null,
    other_groups: otherGroups,
    rows: parsed,
    beginning_balance_cents: group.beginning,
    ending_balance_cents: ending,
    has_balance_column: hasBalance,
    first_date: dates[0] ?? null,
    last_date: dates[dates.length - 1] ?? null,
    issues,
  };
}

/**
 * The register balance as of a date, from the export alone: the Balance column
 * on the last row dated on or before it, or the beginning balance plus the rows
 * up to it. Null when the export does not support a balance.
 */
export function registerBalanceAsOf(reg: Pick<ParsedRegister, "rows" | "beginning_balance_cents" | "kind">, date: ISODate): number | null {
  if (reg.kind !== "detail") return null;
  const sorted = reg.rows.every((r, i) => i === 0 || reg.rows[i - 1].txn_date <= r.txn_date);
  let balance = reg.beginning_balance_cents;
  for (const r of reg.rows) {
    if (r.txn_date > date) {
      if (sorted) break;
      continue;
    }
    if (sorted && r.balance_cents !== null) balance = r.balance_cents;
    else if (balance !== null) balance += r.amount_cents;
    else return null;
  }
  return balance;
}

// ================================================================ reports

export interface ParsedReportLine {
  source_row: number;
  section: string;
  account_name: string;
  amount_cents: number;
  ytd_cents: number | null;
  sort_order: number;
}

export interface ParsedReport {
  report: "pnl" | "balance_sheet";
  company: string | null;
  title: string | null;
  range_label: string | null;
  /** The single month the report title names ("November 2026", "As of November 30, 2026"). Null when it names a range or none. */
  title_period: Period | null;
  /** True when the title names a range of months, so a single Total column is a year to date figure. */
  title_is_range: boolean;
  amount_column: string;
  ytd_column: string | null;
  lines: ParsedReportLine[];
  /** Section totals computed from the lines. */
  section_totals: Record<string, number>;
  issues: ParseIssue[];
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** Months and years named in a label such as "Nov 2026" or "January 1 - November 30, 2026". */
function monthsIn(label: string): { months: number[]; years: number[] } {
  const months: number[] = [];
  for (const m of label.toLowerCase().matchAll(/\b([a-z]{3,9})\b/g)) {
    const idx = MONTHS.findIndex((name) => name === m[1] || (m[1].length >= 3 && m[1].length <= 4 && name.startsWith(m[1].slice(0, 3)) && m[1] !== "mark"));
    if (idx >= 0) months.push(idx + 1);
  }
  const years = [...label.matchAll(/\b(20\d{2})\b/g)].map((m) => Number(m[1]));
  return { months, years };
}

function labelPeriod(label: string | null): { period: Period | null; range: boolean } {
  if (!label) return { period: null, range: false };
  const iso = /\b(20\d{2})-(\d{2})-\d{2}\b/.exec(label);
  if (iso && !/\bto\b|\s-\s/.test(label)) return { period: `${iso[1]}-${iso[2]}`, range: false };
  const us = [...label.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(20\d{2})\b/g)];
  if (us.length === 1) return { period: periodOf(`${us[0][3]}-${us[0][1].padStart(2, "0")}-01`), range: false };
  const { months, years } = monthsIn(label);
  if (months.length === 0 || years.length === 0) return { period: null, range: us.length > 1 };
  const distinct = [...new Set(months)];
  const distinctYears = [...new Set(years)];
  if (distinct.length === 1 && distinctYears.length === 1) {
    return { period: `${distinctYears[0]}-${String(distinct[0]).padStart(2, "0")}`, range: false };
  }
  return { period: null, range: true };
}

const PNL_SECTIONS: Record<string, string> = {
  income: "Income",
  revenue: "Income",
  "ordinary income": "Income",
  "cost of goods sold": "Cost of Goods Sold",
  cogs: "Cost of Goods Sold",
  "cost of sales": "Cost of Goods Sold",
  expenses: "Expenses",
  expense: "Expenses",
  "operating expenses": "Expenses",
  "other income": "Other Income",
  "other expenses": "Other Expenses",
  "other expense": "Other Expenses",
};

const BS_SECTIONS: Record<string, string> = {
  assets: "Assets",
  liabilities: "Liabilities",
  equity: "Equity",
  "shareholders equity": "Equity",
  "stockholders equity": "Equity",
  "owners equity": "Equity",
  "members equity": "Equity",
};

/** Balance sheet groupings that organize the page but are not accounts. */
const BS_STRUCTURE = new Set([
  "liabilities and equity",
  "liabilities and shareholders equity",
  "liabilities and stockholders equity",
  "current assets",
  "bank accounts",
  "accounts receivable",
  "other current assets",
  "fixed assets",
  "other assets",
  "current liabilities",
  "accounts payable",
  "credit cards",
  "other current liabilities",
  "long term liabilities",
]);

const PNL_COMPUTED = new Set(["gross profit", "net operating income", "net ordinary income", "net other income", "net income", "net earnings"]);

export function parseQboReport(text: string, opts: { report: "pnl" | "balance_sheet"; period?: Period | null }): ParsedReport {
  const rows = readRows(text);
  const isPnl = opts.report === "pnl";
  const reportName = isPnl ? "Profit and Loss" : "Balance Sheet";

  // Header: a row whose first cell is blank (or "Account") followed by column labels that are not amounts.
  let headerIndex = -1;
  for (let i = 0; i < Math.min(rows.length, 25); i++) {
    const row = rows[i];
    if (row.length < 2) continue;
    const first = normHeader(row[0] ?? "");
    const labels = row.slice(1).map((c) => c.trim());
    if ((first === "" || first === "account" || first === "distribution account") && labels.some(Boolean) && labels.every((c) => !c || money(c) === null)) {
      headerIndex = i;
      break;
    }
  }
  if (headerIndex < 0) {
    throw new ParseError(`Could not find the column header row (a blank first cell followed by "Total" or the period). Export the ${reportName} to CSV from QBO.`);
  }
  const titles = readTitles(rows, headerIndex);
  const titleText = normName(`${titles.title ?? ""}`);
  if (isPnl && /balance sheet/.test(titleText)) throw new ParseError("This file is a Balance Sheet. Change the document type to QBO Balance Sheet.");
  if (!isPnl && /profit and loss|income statement/.test(titleText)) throw new ParseError("This file is a Profit and Loss. Change the document type to QBO Profit and Loss.");

  const issues: ParseIssue[] = [];
  const labels = rows[headerIndex].map((c) => c.trim());
  const valueCols = labels.map((label, idx) => ({ label, idx })).filter((c) => c.idx > 0 && c.label);
  const titlePeriod = labelPeriod(titles.range_label);

  let ytd = valueCols.find((c) => /\bytd\b|year to date/i.test(c.label)) ?? null;
  let amount = (opts.period ? valueCols.find((c) => c !== ytd && labelPeriod(c.label).period === opts.period) : null) ?? null;
  if (!ytd && valueCols.length > 1) {
    ytd = valueCols.find((c) => c !== amount && (labelPeriod(c.label).range || /^total$/i.test(c.label))) ?? null;
  }
  if (!amount) amount = valueCols.find((c) => c !== ytd) ?? valueCols[0];
  if (ytd === amount) ytd = null;
  if (!isPnl) ytd = null;
  const unused = valueCols.filter((c) => c !== amount && c !== ytd);
  if (unused.length > 0) {
    issues.push(
      review(
        `The report has ${valueCols.length} amount columns. "${amount.label}" was read as the month${ytd ? ` and "${ytd.label}" as year to date` : ""}. Not used: ${unused.map((c) => c.label).slice(0, 6).join(", ")}.`,
      ),
    );
  }

  const sectionMap = isPnl ? PNL_SECTIONS : BS_SECTIONS;
  const lines: ParsedReportLine[] = [];
  const totals: Record<string, number> = {};
  const stated: Record<string, number> = {};
  let section: string | null = null;
  let parents: string[] = [];

  for (let i = headerIndex + 1; i < rows.length; i++) {
    const row = rows[i];
    if (isBlankRow(row)) continue;
    const name = cell(row, 0);
    if (!name) continue;
    const key = normName(name);
    const value = money(cell(row, amount.idx));
    const ytdValue = ytd ? money(cell(row, ytd.idx)) : null;

    const total = /^total(?: for)?\s+(.*)$/i.exec(name);
    if (total) {
      const target = normName(total[1]);
      const targetSection = sectionMap[target] ?? null;
      if (targetSection && value !== null) {
        const computed = totals[targetSection] ?? 0;
        if (computed !== value) {
          issues.push(review(`"${name}" is ${usd(value)} in the file but its lines add up to ${usd(computed)} (file row ${i + 1}).`));
        }
      } else if (value !== null) {
        stated[`total ${target}`] = value;
      }
      if (parents.length > 0 && normName(parents[parents.length - 1]) === target) parents = parents.slice(0, -1);
      continue;
    }
    if (isPnl && PNL_COMPUTED.has(key)) {
      if (value !== null) stated[key] = value;
      continue;
    }
    if (value === null) {
      const next = sectionMap[key];
      if (next) {
        section = next;
        parents = [];
      } else if (!isPnl && BS_STRUCTURE.has(key)) {
        parents = [];
      } else if (rows[i].filter((c) => c.trim()).length === 1 && i > headerIndex) {
        // A parent account with sub-accounts below it, or a footer line. Footers never get children, so they are harmless.
        parents = [...parents, name];
      }
      continue;
    }
    if (sectionMap[key] && parents.length === 0 && !lines.some((l) => l.section === sectionMap[key])) {
      // A collapsed report: the section row itself carries the total and there is no account detail.
      section = sectionMap[key];
      issues.push(review(`"${name}" has an amount but no account lines under it (file row ${i + 1}). Export the report expanded so each account is listed.`));
      continue;
    }
    if (!section) {
      issues.push(review(`"${name}" (${usd(value)}, file row ${i + 1}) is not under a section of the ${reportName} and was not imported.`));
      continue;
    }
    lines.push({
      source_row: i + 1,
      section,
      account_name: [...parents, name].join(":"),
      amount_cents: value,
      ytd_cents: ytdValue,
      sort_order: lines.length,
    });
    totals[section] = (totals[section] ?? 0) + value;
  }
  if (lines.length === 0) throw new ParseError(`No account lines were found in this ${reportName}.`);

  if (isPnl) {
    const net =
      (totals["Income"] ?? 0) - (totals["Cost of Goods Sold"] ?? 0) - (totals["Expenses"] ?? 0) + (totals["Other Income"] ?? 0) - (totals["Other Expenses"] ?? 0);
    const statedNet = stated["net income"] ?? stated["net earnings"];
    if (statedNet !== undefined && statedNet !== net) {
      issues.push(review(`Net Income is ${usd(statedNet)} in the file but the lines give ${usd(net)}: a difference of ${usd(statedNet - net)}.`));
    }
    if (titlePeriod.range && !ytd && valueCols.length === 1) {
      issues.push(
        review(
          `The report covers a range (${titles.range_label}), so its single column is a total for the range, not one month. Export the month on its own, or add a column for the month.`,
        ),
      );
    }
  } else {
    const assets = totals["Assets"] ?? 0;
    const other = (totals["Liabilities"] ?? 0) + (totals["Equity"] ?? 0);
    if (assets !== other) {
      issues.push(
        review(`The balance sheet does not balance: assets ${usd(assets)}, liabilities and equity ${usd(other)}, a difference of ${usd(assets - other)}.`),
      );
    }
    const statedAssets = stated["total assets"];
    if (statedAssets !== undefined && statedAssets !== assets) {
      issues.push(review(`TOTAL ASSETS is ${usd(statedAssets)} in the file but the asset lines add up to ${usd(assets)}.`));
    }
  }

  return {
    report: opts.report,
    ...titles,
    title_period: titlePeriod.period,
    title_is_range: titlePeriod.range,
    amount_column: amount.label,
    ytd_column: ytd?.label ?? null,
    lines,
    section_totals: totals,
    issues,
  };
}

// ================================================================ account list

export interface ParsedCoaAccount {
  source_row: number;
  name: string;
  account_type: string;
  detail_type: string | null;
  number: string | null;
  is_balance_sheet: boolean;
}

export interface ParsedAccountList {
  company: string | null;
  accounts: ParsedCoaAccount[];
  issues: ParseIssue[];
}

/** Income statement account types. Every other QBO type sits on the balance sheet. */
export function isBalanceSheetType(accountType: string): boolean {
  return !/\b(income|revenue|expense|expenses|cost of goods sold|cogs)\b/i.test(accountType);
}

export function parseQboAccountList(text: string): ParsedAccountList {
  const rows = readRows(text);
  let headerIndex = -1;
  let nameCol = -1;
  let typeCol = -1;
  let detailCol: number | null = null;
  let numberCol: number | null = null;
  for (let i = 0; i < Math.min(rows.length, 25); i++) {
    const raw = rows[i].map((c) => c.trim());
    // "Account #" and "Account No." are the number column, not the name.
    const h = raw.map((c) => (/#|\bno\.?$|\bnumber\b/i.test(c) ? "number" : normHeader(c)));
    const type = findColumn(h, ["type", "account type"]);
    const name = findColumn(h, ["full name", "account", "account name", "name"]);
    if (type === null || name === null) continue;
    headerIndex = i;
    nameCol = name;
    typeCol = type;
    detailCol = findColumn(h, ["detail type"]);
    numberCol = findColumn(h, ["number"]);
    break;
  }
  if (headerIndex < 0) {
    throw new ParseError('Could not find the column headers. An Account List export needs an Account (or Full name) column and a Type column.');
  }
  const titles = readTitles(rows, headerIndex);
  const issues: ParseIssue[] = [];
  const accounts: ParsedCoaAccount[] = [];
  const seen = new Map<string, number>();
  let longNumbers = 0;
  for (let i = headerIndex + 1; i < rows.length; i++) {
    const row = rows[i];
    if (isBlankRow(row)) continue;
    const name = cell(row, nameCol);
    const type = cell(row, typeCol);
    if (!name || !type) continue;
    const key = name.toLowerCase();
    const earlier = seen.get(key);
    if (earlier !== undefined) {
      issues.push(review(`"${name}" is listed twice (file rows ${earlier} and ${i + 1}). The first was kept.`));
      continue;
    }
    seen.set(key, i + 1);
    // General ledger numbers are short. Anything longer could be a bank account number and is never stored.
    let number: string | null = cell(row, numberCol) || null;
    if (number && number.replace(/\D/g, "").length > 6) {
      number = null;
      longNumbers++;
    }
    accounts.push({
      source_row: i + 1,
      name,
      account_type: type,
      detail_type: cell(row, detailCol) || null,
      number,
      is_balance_sheet: isBalanceSheetType(type),
    });
  }
  if (accounts.length === 0) throw new ParseError("No accounts were found in this Account List.");
  if (longNumbers > 0) {
    issues.push(note(`${longNumbers} account ${longNumbers === 1 ? "number is" : "numbers are"} longer than a ledger number and ${longNumbers === 1 ? "was" : "were"} not stored.`));
  }
  return { company: titles.company, accounts, issues };
}
