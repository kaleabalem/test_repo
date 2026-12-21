/**
 * Bank and card statement CSV parser. Pure.
 *
 * Output amounts are integer cents signed by their effect on the account balance,
 * the convention used everywhere in the app:
 *
 *   bank account   deposit positive, withdrawal negative, balance as shown
 *   credit card    purchase negative, payment or refund positive, balance owed negative
 *
 * Sign rules, in the order they are applied:
 *
 * 1. Separate Debit and Credit columns (also Withdrawals and Deposits, Charges and
 *    Payments): amount = credit minus debit, for every account type. A debit always
 *    lowers a bank balance and always raises what is owed on a card.
 * 2. One Amount column on a bank account: the sign in the file is kept. When every
 *    amount is unsigned and a Type or Dr/Cr column says which is which, that column
 *    signs the amount. When a Balance column runs opposite to the amounts, the
 *    amounts are flipped to agree with the bank's own balances.
 * 3. One Amount column on a credit card: card downloads usually list purchases as
 *    positive numbers, some list them as negative. The caller can state which
 *    (`cardAmounts`). On "auto" the file itself decides, strongest evidence first:
 *      a. a Balance column: the amounts must move the balance, and the balance
 *         column says whether the file shows what is owed as a positive number;
 *      b. a Type or Dr/Cr column (Sale, Payment, Debit, Credit);
 *      c. rows that read as a payment (PAYMENT, AUTOPAY, THANK YOU);
 *      d. failing all of that, the more common sign is taken to be purchases and
 *         the statement is flagged for review.
 *    A file where every amount carries the same sign is a special case, because
 *    the Amount column then cannot tell a purchase from a payment. A Type column
 *    that classifies every row signs each row. Without one, a file that also has
 *    rows reading as a payment or refund is refused: the sign is never guessed
 *    from the wording. The uploader can state the convention to import it anyway,
 *    and those rows are then flagged for review.
 * 4. A card's balance column and its Previous Balance and New Balance rows are
 *    stored as negative when money is owed.
 *
 * Nothing is invented: a row that cannot be read is reported and left out, a
 * balance is reported only when the file carries it, and the foot check compares
 * opening balance plus the lines against the ending balance without adjusting either.
 */

import type { AccountType, ISODate } from "@/lib/db/types";

import {
  cell,
  findColumn,
  isBlankRow,
  looksDayFirst,
  money,
  normHeader,
  note,
  ParseError,
  parseDate,
  readRows,
  review,
  type ParseIssue,
} from "./csv";
import { footCheck, type FootCheck } from "./foot";

export type CardAmounts = "auto" | "purchases_positive" | "purchases_negative";

export interface StatementCsvOptions {
  accountType: AccountType;
  /** Credit cards with a single Amount column only. Default "auto". */
  cardAmounts?: CardAmounts;
}

export interface ParsedStatementLine {
  /** 1-based, in date order as the statement runs. */
  line_no: number;
  /** 1-based row of the uploaded file this line was read from. */
  source_row: number;
  posted_date: ISODate;
  amount_cents: number;
  description: string;
  running_balance_cents: number | null;
  check_number: string | null;
}

export interface ParsedStatement {
  lines: ParsedStatementLine[];
  /** Null when the file does not carry it. */
  opening_balance_cents: number | null;
  ending_balance_cents: number | null;
  /** Where the balances came from. */
  balance_source: "balance_column" | "summary_rows" | "mixed" | "none";
  /** Dates stated in the file (statement period row, or the date on a balance row). */
  stated_start_date: ISODate | null;
  stated_end_date: ISODate | null;
  first_date: ISODate | null;
  last_date: ISODate | null;
  foot: FootCheck;
  issues: ParseIssue[];
  /** Plain sentence describing the sign rule that was applied, for the audit trail. */
  sign_rule: string;
  /** Header text of the columns that were used. */
  columns: Record<string, string>;
  /** True when the file listed the newest transaction first and was put in date order. */
  reversed: boolean;
}

const DATE = ["posting date", "posted date", "post date", "date posted", "date", "transaction date", "trans date", "effective date", "booking date"];
const DESC = ["description", "transaction description", "original description", "memo", "details", "payee", "name", "merchant", "narrative", "transaction"];
const DESC_EXTRA = ["memo", "extended description", "additional info", "notes"];
const AMOUNT = ["amount", "transaction amount", "amount usd", "amt", "net amount"];
const DEBIT = ["debit", "debits", "debit amount", "withdrawal", "withdrawals", "withdrawal amount", "money out", "paid out", "charges", "charge"];
const CREDIT = ["credit", "credits", "credit amount", "deposit", "deposits", "deposit amount", "money in", "paid in", "payments"];
const BALANCE = ["balance", "running balance", "running bal", "ledger balance", "account balance", "current balance"];
const CHECK = ["check number", "check no", "check num", "check", "check or slip", "cheque number", "cheque no", "chk", "check serial number", "serial number"];
const KIND = ["type", "transaction type", "dr cr", "debit credit", "credit debit", "cr dr", "credit or debit", "details"];

const OPEN_RE = /^(statement\s+|your\s+)?(beginning|opening|previous|prior|starting)\s+(statement\s+)?bal(ance)?\b/i;
const END_RE = /^(statement\s+|your\s+)?(ending|closing|new)\s+(statement\s+)?bal(ance)?\b/i;
const MONEY_IN_TEXT = /[-(]?\$?\s?\d[\d,]*\.\d{2}\)?(?:\s?(?:CR|DR))?/i;
const DATE_IN_TEXT = /(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|[A-Za-z]{3,9}\.? \d{1,2},? \d{4})/g;
const PAYMENT_RE = /\b(payment|autopay|auto pay|thank you|pymt|pmt received)\b/i;
const REFUND_RE = /\b(refund|refunded|reversal|statement credit|credit adjustment|cash ?back|rebate)\b/i;

interface Columns {
  header: number;
  date: number;
  desc: number;
  descExtra: number | null;
  amount: number | null;
  debit: number | null;
  credit: number | null;
  balance: number | null;
  check: number | null;
  kind: number | null;
}

function findHeader(rows: string[][]): Columns | null {
  const limit = Math.min(rows.length, 60);
  for (let i = 0; i < limit; i++) {
    const header = rows[i].map(normHeader);
    const date = findColumn(header, DATE);
    if (date === null) continue;
    const amount = findColumn(header, AMOUNT);
    const debit = findColumn(header, DEBIT);
    const credit = findColumn(header, CREDIT);
    if (amount === null && debit === null && credit === null) continue;
    const desc = findColumn(header, DESC);
    if (desc === null) continue;
    let kind = findColumn(header, KIND);
    if (kind === desc) kind = null;
    let descExtra = findColumn(header, DESC_EXTRA);
    if (descExtra === desc) descExtra = null;
    return {
      header: i,
      date,
      desc,
      descExtra,
      amount,
      debit,
      credit,
      balance: findColumn(header, BALANCE),
      check: findColumn(header, CHECK),
      kind,
    };
  }
  return null;
}

interface Summary {
  kind: "opening" | "ending";
  value: number;
  date: ISODate | null;
  row: number;
}

/** A Beginning Balance or Ending Balance row, wherever it sits in the file. */
function readSummary(row: string[], rowNo: number, cols: Columns | null, dayFirst: boolean): Summary | null {
  const text = row.map((c) => c.trim()).filter(Boolean);
  const label = text.find((c) => OPEN_RE.test(c) || END_RE.test(c));
  if (!label) return null;
  const kind = OPEN_RE.test(label) ? "opening" : "ending";

  let value: number | null = null;
  if (cols) {
    value = money(cell(row, cols.balance));
    if (value === null) value = money(cell(row, cols.amount));
    if (value === null) value = money(cell(row, cols.credit)) ?? money(cell(row, cols.debit));
  }
  if (value === null) {
    for (let i = row.length - 1; i >= 0 && value === null; i--) {
      if (row[i].trim() === label) continue;
      value = money(row[i]);
    }
  }
  if (value === null) {
    const after = label.replace(OPEN_RE, "").replace(END_RE, "");
    const m = MONEY_IN_TEXT.exec(after);
    if (m) value = money(m[0]);
  }
  if (value === null) return null;

  let date: ISODate | null = null;
  for (const c of text) {
    for (const m of c.matchAll(DATE_IN_TEXT)) date = parseDate(m[1], { dayFirst }) ?? date;
  }
  return { kind, value, date, row: rowNo };
}

/** "Statement Period: 11/01/2026 to 11/30/2026" in the rows above the header. */
function readPeriodRow(row: string[], dayFirst: boolean): { start: ISODate; end: ISODate } | null {
  const joined = row.join(" ");
  if (!/\b(period|statement|from|through)\b/i.test(joined)) return null;
  const dates: ISODate[] = [];
  for (const m of joined.matchAll(DATE_IN_TEXT)) {
    const d = parseDate(m[1], { dayFirst });
    if (d) dates.push(d);
  }
  if (dates.length !== 2 || dates[0] > dates[1]) return null;
  return { start: dates[0], end: dates[1] };
}

/** What a Type or Dr/Cr cell says about direction: -1 lowers the balance, 1 raises it. */
function kindSign(text: string, isCard: boolean): -1 | 1 | null {
  const t = text.trim().toLowerCase();
  if (!t) return null;
  if (/^(debit|dr|withdrawal|withdraw|check|chk|fee|purchase|sale|charge|pos|atm|ach debit)\b/.test(t)) return -1;
  if (/^(credit|cr|deposit|dslip|interest|refund|return|ach credit)\b/.test(t)) return 1;
  if (/^payment\b/.test(t)) return isCard ? 1 : -1;
  return null;
}

interface Raw {
  row: number;
  date: ISODate;
  amount: number;
  desc: string;
  balance: number | null;
  check: string | null;
  kind: string;
}

/** 1 when the balances move with the amounts, -1 when they move against them, null when the file cannot say. */
function chainFactor(amounts: number[], balances: (number | null)[]): 1 | -1 | null {
  let tests = 0;
  let same = 0;
  let opposite = 0;
  for (let i = 1; i < amounts.length; i++) {
    const prev = balances[i - 1];
    const cur = balances[i];
    if (prev === null || cur === null || amounts[i] === 0) continue;
    tests++;
    if (cur - prev === amounts[i]) same++;
    else if (cur - prev === -amounts[i]) opposite++;
  }
  if (tests === 0) return null;
  if (same > opposite && same * 5 >= tests * 4) return 1;
  if (opposite > same && opposite * 5 >= tests * 4) return -1;
  return null;
}

function majority(values: number[]): 1 | -1 | null {
  const pos = values.filter((v) => v > 0).length;
  const neg = values.filter((v) => v < 0).length;
  if (pos === neg) return null;
  return pos > neg ? 1 : -1;
}

const usd = (cents: number) => {
  const abs = Math.abs(cents);
  const text = `${Math.floor(abs / 100).toLocaleString("en-US")}.${String(abs % 100).padStart(2, "0")}`;
  return cents < 0 ? `(${text})` : text;
};

export function parseStatementCsv(text: string, opts: StatementCsvOptions): ParsedStatement {
  const rows = readRows(text);
  const cols = findHeader(rows);
  if (!cols) {
    throw new ParseError(
      "Could not find the column headers. A statement CSV needs a Date column, a Description column and either an Amount column or Debit and Credit columns.",
    );
  }
  const isCard = opts.accountType === "credit_card";
  const issues: ParseIssue[] = [];
  const headerRow = rows[cols.header];
  const columns: Record<string, string> = { date: cell(headerRow, cols.date), description: cell(headerRow, cols.desc) };
  if (cols.amount !== null) columns.amount = cell(headerRow, cols.amount);
  if (cols.debit !== null) columns.debit = cell(headerRow, cols.debit);
  if (cols.credit !== null) columns.credit = cell(headerRow, cols.credit);
  if (cols.balance !== null) columns.balance = cell(headerRow, cols.balance);
  if (cols.check !== null) columns.check_number = cell(headerRow, cols.check);

  const body = rows.slice(cols.header + 1);
  const dayFirst = looksDayFirst(body.map((r) => cell(r, cols.date)).filter(Boolean));

  // Rows above the header: statement period and balances stated as key and value.
  const summaries: Summary[] = [];
  let statedStart: ISODate | null = null;
  let statedEnd: ISODate | null = null;
  for (let i = 0; i < cols.header; i++) {
    if (isBlankRow(rows[i])) continue;
    const s = readSummary(rows[i], i + 1, null, dayFirst);
    if (s) {
      summaries.push(s);
      continue;
    }
    const p = readPeriodRow(rows[i], dayFirst);
    if (p) {
      statedStart = p.start;
      statedEnd = p.end;
    }
  }

  const useDebitCredit =
    (cols.debit !== null || cols.credit !== null) &&
    body.some((r) => money(cell(r, cols.debit)) !== null || money(cell(r, cols.credit)) !== null);
  if (!useDebitCredit && cols.amount === null) {
    throw new ParseError("The Debit and Credit columns are empty and there is no Amount column, so no amounts could be read.");
  }

  let raws: Raw[] = [];
  let skippedTotals = 0;
  for (let i = 0; i < body.length; i++) {
    const row = body[i];
    const rowNo = cols.header + 2 + i;
    if (isBlankRow(row)) continue;

    const summary = readSummary(row, rowNo, cols, dayFirst);
    if (summary) {
      summaries.push(summary);
      continue;
    }
    const dateText = cell(row, cols.date);
    const date = parseDate(dateText, { dayFirst });
    let desc = cell(row, cols.desc);
    const extra = cell(row, cols.descExtra);
    if (!desc && extra) desc = extra;

    let amount: number | null;
    if (useDebitCredit) {
      const debit = money(cell(row, cols.debit));
      const credit = money(cell(row, cols.credit));
      if (debit === null && credit === null) amount = null;
      else {
        amount = Math.abs(credit ?? 0) - Math.abs(debit ?? 0);
        if (debit && credit) {
          issues.push(review(`File row ${rowNo} has both a debit (${usd(Math.abs(debit))}) and a credit (${usd(Math.abs(credit))}). The net was imported: check it against the statement.`));
        }
      }
    } else {
      amount = money(cell(row, cols.amount));
    }

    if (!date) {
      const label = row.map((c) => c.trim()).find(Boolean) ?? "";
      if (/^(total|totals|subtotal)\b/i.test(label) || /^(total|totals|subtotal)\b/i.test(desc)) {
        skippedTotals++;
        continue;
      }
      if (amount !== null) {
        issues.push(
          review(
            dateText
              ? `File row ${rowNo} has an amount of ${usd(amount)} but its date "${dateText}" could not be read. The row was not imported.`
              : `File row ${rowNo} has an amount of ${usd(amount)} and no date. The row was not imported.`,
          ),
        );
      }
      continue;
    }
    if (amount === null) {
      issues.push(review(`File row ${rowNo} (${date}, "${desc.slice(0, 60)}") has no readable amount. The row was not imported.`));
      continue;
    }
    raws.push({
      row: rowNo,
      date,
      amount,
      desc,
      balance: money(cell(row, cols.balance)),
      check: cell(row, cols.check).replace(/^#/, "") || null,
      kind: cell(row, cols.kind),
    });
  }
  if (raws.length === 0) throw new ParseError("No transactions were found below the header row.");
  if (skippedTotals > 0) issues.push(note(`${skippedTotals} total ${skippedTotals === 1 ? "row was" : "rows were"} skipped.`));

  // ---- order: statements run oldest first. Bank downloads are often newest first.
  let reversed = false;
  const firstDate = raws[0].date;
  const lastDate = raws[raws.length - 1].date;
  if (firstDate > lastDate) reversed = true;
  else if (firstDate === lastDate && raws.some((r) => r.balance !== null)) {
    const asIs = chainFactor(raws.map((r) => r.amount), raws.map((r) => r.balance));
    const flipped = [...raws].reverse();
    const other = chainFactor(flipped.map((r) => r.amount), flipped.map((r) => r.balance));
    if (asIs === null && other !== null) reversed = true;
  }
  if (reversed) raws = [...raws].reverse();
  for (let i = 1; i < raws.length; i++) {
    if (raws[i].date < raws[i - 1].date) {
      issues.push(review(`The file is not in date order near file row ${raws[i].row}. Lines were kept in file order: check the running balance.`));
      break;
    }
  }

  // ---- sign
  let signRule: string;
  let m: 1 | -1 = 1; // multiplier for amounts
  let s: 1 | -1 = 1; // multiplier for balances
  const amounts = raws.map((r) => r.amount);
  const balances = raws.map((r) => r.balance);
  const summaryValues = summaries.map((x) => x.value).filter((v) => v !== 0);
  const balanceMajority = majority([...balances.filter((b): b is number => b !== null), ...summaryValues]);
  // A card file that shows what is owed as a positive number needs its balances negated.
  const owedSign: 1 | -1 | null = balanceMajority === null ? null : balanceMajority === 1 ? -1 : 1;

  if (useDebitCredit) {
    signRule = "Debit and Credit columns: amount is credit minus debit.";
    if (isCard) {
      const f = chainFactor(amounts, balances);
      s = f ?? owedSign ?? -1;
    }
  } else if (!isCard) {
    const unsigned = amounts.every((a) => a >= 0);
    const signs = raws.map((r) => kindSign(r.kind, false));
    if (unsigned && cols.kind !== null && signs.some((x) => x === -1) && signs.every((x) => x !== null)) {
      for (let i = 0; i < raws.length; i++) raws[i].amount = signs[i]! * Math.abs(raws[i].amount);
      signRule = `Amounts are unsigned in the file: the "${cell(headerRow, cols.kind)}" column decides debit or credit.`;
    } else {
      const f = chainFactor(amounts, balances);
      if (f === -1) {
        m = -1;
        signRule = "The Amount column runs opposite to the Balance column, so amounts were flipped to agree with the bank's balances.";
        issues.push(note(signRule));
      } else {
        signRule = "Single Amount column on a bank account: signs kept as shown in the file.";
        if (unsigned && raws.length > 1 && f === null) {
          issues.push(
            review(
              "Every amount in the file is positive and there is no Debit, Credit or Type column, so withdrawals cannot be told from deposits. Amounts were imported as shown.",
            ),
          );
        }
      }
    }
  } else {
    const choice = opts.cardAmounts ?? "auto";
    const f = chainFactor(amounts, balances);
    // When every amount carries the same sign, the Amount column alone cannot tell a purchase from a payment.
    const nonZero = raws.filter((r) => r.amount !== 0);
    const oneSign = nonZero.length > 0 && (nonZero.every((r) => r.amount > 0) || nonZero.every((r) => r.amount < 0));
    const kinds = raws.map((r) => kindSign(r.kind, true));
    const kindsComplete = cols.kind !== null && raws.every((r, i) => r.amount === 0 || kinds[i] !== null);
    const creditLike = nonZero.filter((r) => (PAYMENT_RE.test(r.desc) || REFUND_RE.test(r.desc)) && !/\bfee\b/i.test(r.desc));
    const mixedUp = oneSign && !kindsComplete && creditLike.length > 0 && creditLike.length < nonZero.length;
    const creditRows = creditLike.map((r) => r.row).join(", ");

    if (oneSign && kindsComplete) {
      for (let i = 0; i < raws.length; i++) raws[i].amount = (kinds[i] ?? 1) * Math.abs(raws[i].amount);
      s = owedSign ?? -1;
      signRule = `Every amount in the file carries the same sign: the "${cell(headerRow, cols.kind)}" column tells purchases from payments and credits.`;
    } else if (mixedUp && choice === "auto") {
      // Reading a payment as a purchase (or the reverse) doubles the error, so the sign is never guessed from the wording.
      throw new ParseError(
        `Every amount in this card file carries the same sign and no Type or Debit and Credit column tells purchases from payments, but file ${creditLike.length === 1 ? "row" : "rows"} ${creditRows} ${creditLike.length === 1 ? "reads" : "read"} as a payment or refund. Download the activity with a Type column or signed amounts, or upload the PDF statement. If ${creditLike.length === 1 ? "that row is a purchase" : "those rows are purchases"}, state how the file lists purchases and upload again.`,
      );
    } else if (choice !== "auto") {
      m = choice === "purchases_positive" ? -1 : 1;
      s = f !== null ? ((f * m) as 1 | -1) : (owedSign ?? -1);
      signRule =
        choice === "purchases_positive"
          ? "Card file lists purchases as positive (chosen at upload): amounts were negated."
          : "Card file lists purchases as negative (chosen at upload): amounts kept as shown.";
      if (mixedUp) {
        issues.push(
          review(
            `File ${creditLike.length === 1 ? "row" : "rows"} ${creditRows} ${creditLike.length === 1 ? "reads" : "read"} as a payment or refund but ${creditLike.length === 1 ? "carries" : "carry"} the same sign as the purchases. Every row was imported as a purchase, as chosen at upload: check ${creditLike.length === 1 ? "it" : "them"} against the statement.`,
          ),
        );
      }
    } else if (f !== null && owedSign !== null) {
      s = owedSign;
      m = (f * s) as 1 | -1;
      signRule =
        m === -1
          ? "Card file lists purchases as positive (shown by its Balance column): amounts were negated."
          : "Card file lists purchases as negative (shown by its Balance column): amounts kept as shown.";
    } else {
      const signs = raws.map((r) => kindSign(r.kind, true));
      const agree = raws.filter((r, i) => signs[i] !== null && r.amount !== 0 && Math.sign(r.amount) === signs[i]).length;
      const disagree = raws.filter((r, i) => signs[i] !== null && r.amount !== 0 && Math.sign(r.amount) === -signs[i]!).length;
      const payments = raws.filter((r) => r.amount !== 0 && PAYMENT_RE.test(r.desc) && !/\bfee\b/i.test(r.desc));
      const paymentSign = majority(payments.map((r) => r.amount));
      if (agree !== disagree && agree + disagree > 0) {
        m = agree > disagree ? 1 : -1;
        signRule = `Card amounts signed by the "${cell(headerRow, cols.kind)}" column.`;
      } else if (paymentSign !== null) {
        m = paymentSign === 1 ? 1 : -1;
        signRule =
          m === -1
            ? "Card file lists purchases as positive (its payment rows are negative): amounts were negated."
            : "Card file lists purchases as negative (its payment rows are positive): amounts kept as shown.";
      } else {
        const common = majority(amounts);
        m = common === -1 ? 1 : -1;
        signRule =
          m === -1
            ? "Card file has no balance, type or payment row to show its sign convention. Most amounts are positive, so they were read as purchases and negated."
            : "Card file has no balance, type or payment row to show its sign convention. Most amounts are negative, so they were read as purchases and kept as shown.";
        issues.push(review(`${signRule} Confirm against the statement, or upload again and state how the file lists purchases.`));
      }
      s = f !== null ? ((f * m) as 1 | -1) : (owedSign ?? -1);
    }
  }

  const lines: ParsedStatementLine[] = raws.map((r, i) => ({
    line_no: i + 1,
    source_row: r.row,
    posted_date: r.date,
    amount_cents: m * r.amount || 0,
    description: r.desc,
    running_balance_cents: r.balance === null ? null : s * r.balance || 0,
    check_number: r.check,
  }));

  // ---- balances
  const first = lines[0];
  const last = lines[lines.length - 1];
  const derivedOpening = first.running_balance_cents === null ? null : first.running_balance_cents - first.amount_cents;
  const derivedEnding = last.running_balance_cents;
  const statedOpening = summaries.find((x) => x.kind === "opening");
  const statedEnding = [...summaries].reverse().find((x) => x.kind === "ending");
  const norm = (v: number) => (isCard ? s * v || 0 : v);

  let opening = derivedOpening;
  let ending = derivedEnding;
  let usedSummary = false;
  if (statedOpening) {
    const v = norm(statedOpening.value);
    if (derivedOpening !== null && derivedOpening !== v) {
      issues.push(
        review(
          `The file states an opening balance of ${usd(v)} (file row ${statedOpening.row}) but the running balance implies ${usd(derivedOpening)}. The stated balance was used.`,
        ),
      );
    }
    opening = v;
    usedSummary = true;
    if (statedOpening.date && !statedStart) statedStart = statedOpening.date;
  }
  if (statedEnding) {
    const v = norm(statedEnding.value);
    if (derivedEnding !== null && derivedEnding !== v) {
      issues.push(
        review(
          `The file states an ending balance of ${usd(v)} (file row ${statedEnding.row}) but the running balance on the last line is ${usd(derivedEnding)}. The stated balance was used.`,
        ),
      );
    }
    ending = v;
    usedSummary = true;
    if (statedEnding.date) statedEnd = statedEnding.date;
  }
  const usedColumn = (opening !== null && opening === derivedOpening && !statedOpening) || (ending !== null && ending === derivedEnding && !statedEnding);
  const balance_source = usedSummary && usedColumn ? "mixed" : usedSummary ? "summary_rows" : usedColumn ? "balance_column" : "none";

  // ---- running balance must follow line by line
  let breaks = 0;
  for (let i = 1; i < lines.length; i++) {
    const prev = lines[i - 1].running_balance_cents;
    const cur = lines[i].running_balance_cents;
    if (prev === null || cur === null) continue;
    const off = cur - prev - lines[i].amount_cents;
    if (off === 0) continue;
    breaks++;
    if (breaks <= 8) {
      issues.push(review(`The running balance does not follow from the line above: off by ${usd(off)} (file row ${lines[i].source_row}).`, lines[i].line_no));
    }
  }
  if (breaks > 8) issues.push(review(`${breaks - 8} more lines have a running balance that does not follow from the line above.`));

  const foot = footCheck(opening, ending, lines.map((l) => l.amount_cents));
  if (opening === null || ending === null) {
    issues.push(
      review(
        opening === null && ending === null
          ? "The file carries no opening or ending balance, so the foot check could not run. Enter the balances from the statement."
          : `The file carries no ${opening === null ? "opening" : "ending"} balance, so the foot check could not run. Enter it from the statement.`,
      ),
    );
  }
  if (reversed) issues.push(note("The file listed the newest transaction first. Lines were put in date order."));

  const dates = lines.map((l) => l.posted_date).sort();
  return {
    lines,
    opening_balance_cents: opening,
    ending_balance_cents: ending,
    balance_source,
    stated_start_date: statedStart,
    stated_end_date: statedEnd,
    first_date: dates[0] ?? null,
    last_date: dates[dates.length - 1] ?? null,
    foot,
    issues,
    sign_rule: signRule,
    columns,
    reversed,
  };
}
