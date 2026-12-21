import { describe, expect, it } from "vitest";

import { ParseError } from "../csv";
import { isBalanceSheetType, parseQboAccountList, parseQboRegister, parseQboReport, registerBalanceAsOf } from "../qbo-csv";

const checking = {
  kind: "detail" as const,
  accountType: "checking" as const,
  accountNames: ["Operating Checking (4471)", "Operating Checking"],
  accountMask: "4471",
  strictName: true,
};

const DETAIL = [
  "Vance Music LLC",
  "Transaction Detail by Account",
  '"November 1-30, 2026"',
  "",
  ",Date,Transaction Type,Num,Name,Memo/Description,Split,Clr,Amount,Balance",
  "Operating Checking (4471),,,,,,,,,",
  '   Beginning Balance,,,,,,,,,"10,000.00"',
  ',11/02/2026,Expense,,,RENT || ACH DEBIT RENT,Rent,C,"-3,200.00","6,800.00"',
  ',11/02/2026,Deposit,,,ROYALTY,Royalty Income,R,"1,250.50","8,050.50"',
  ",11/07/2026,Check,1045,Halden Strings,Voided,Contract Labor,C,0.00,\"8,050.50\"",
  ",11/28/2026,Check,1048,Tessellate Design,Poster layout,-Split-,,-600.00,\"7,450.50\"",
  ",12/01/2026,Expense,,,DECEMBER RENT,Rent,,\"-3,200.00\",\"4,250.50\"",
  'Total for Operating Checking (4471),,,,,,,,"-$5,749.50",',
  "Reserve Savings (9902),,,,,,,,,",
  '   Beginning Balance,,,,,,,,,"250,000.00"',
  ",11/30/2026,Deposit,,,INTEREST,Interest Income,C,31.18,\"250,031.18\"",
  "Total for Reserve Savings (9902),,,,,,,,$31.18,",
  "",
  '"Monday, Dec 21, 2026 09:00:00 AM GMT-5 - Cash Basis"',
].join("\n");

describe("parseQboRegister: Transaction Detail by Account", () => {
  it("reads the selected account's register and ignores the others", () => {
    const reg = parseQboRegister(DETAIL, checking);
    expect(reg.company).toBe("Vance Music LLC");
    expect(reg.title).toBe("Transaction Detail by Account");
    expect(reg.group_name).toBe("Operating Checking (4471)");
    expect(reg.other_groups).toEqual(["Reserve Savings (9902)"]);
    expect(reg.beginning_balance_cents).toBe(1000000);
    expect(reg.ending_balance_cents).toBe(425050);
    expect(reg.rows).toHaveLength(5);
    expect(reg.rows[0]).toMatchObject({
      source_row: 8,
      txn_date: "2026-11-02",
      txn_type: "Expense",
      doc_num: null,
      payee: null,
      memo: "RENT || ACH DEBIT RENT",
      category: "Rent",
      amount_cents: -320000,
      balance_cents: 680000,
      cleared_status: "cleared",
      is_voided: false,
    });
    expect(reg.rows.map((r) => r.cleared_status)).toEqual(["cleared", "reconciled", "cleared", "uncleared", "uncleared"]);
    expect(reg.issues.filter((i) => i.severity === "review")).toEqual([]);
  });

  it("marks voided rows and leaves a -Split- category blank", () => {
    const reg = parseQboRegister(DETAIL, checking);
    expect(reg.rows[2]).toMatchObject({ doc_num: "1045", amount_cents: 0, is_voided: true });
    expect(reg.rows[3]).toMatchObject({ doc_num: "1048", category: null, is_voided: false });
    expect(reg.issues.some((i) => /-Split-/.test(i.note))).toBe(true);
  });

  it("gives every row a unique reference that does not depend on rows of other days", () => {
    const reg = parseQboRegister(DETAIL, checking);
    expect(reg.rows.map((r) => r.row_ref)).toEqual(["TD-4471-261102-01", "TD-4471-261102-02", "TD-4471-261107-1045", "TD-4471-261128-1048", "TD-4471-261201-01"]);
    // A row inserted on another day leaves the existing references alone.
    const inserted = DETAIL.replace(',11/07/2026,Check,1045', ',11/05/2026,Expense,,,FEE,Bank Fees,C,0.00,"8,050.50"\n,11/07/2026,Check,1045');
    const again = parseQboRegister(inserted, checking);
    expect(again.rows.map((r) => r.row_ref).filter((ref) => ref !== "TD-4471-261105-01")).toEqual(reg.rows.map((r) => r.row_ref));
  });

  it("reports the register balance as of a date from the export alone", () => {
    const reg = parseQboRegister(DETAIL, checking);
    expect(registerBalanceAsOf(reg, "2026-11-30")).toBe(745050);
    expect(registerBalanceAsOf(reg, "2026-11-02")).toBe(805050);
    expect(registerBalanceAsOf(reg, "2026-10-31")).toBe(1000000);
    expect(registerBalanceAsOf(reg, "2026-12-31")).toBe(425050);
  });

  it("rejects an export for another account instead of assuming", () => {
    const other = { ...checking, accountNames: ["Studio Checking (3108)"], accountMask: "3108" };
    expect(() => parseQboRegister(DETAIL, other)).toThrow(ParseError);
    expect(() => parseQboRegister(DETAIL, other)).toThrow(/Operating Checking \(4471\), Reserve Savings \(9902\)/);
  });

  it("accepts the only register for an account with no QBO name on file, and asks for confirmation", () => {
    const single = DETAIL.split("\n")
      .filter((_, i) => i < 13 || i > 16)
      .join("\n");
    const reg = parseQboRegister(single, { ...checking, accountNames: ["Main"], accountMask: "0001", strictName: false });
    expect(reg.rows).toHaveLength(5);
    expect(reg.issues.some((i) => i.severity === "review" && /confirm it is the right account/.test(i.note))).toBe(true);
    expect(() => parseQboRegister(single, { ...checking, accountNames: ["Main"], accountMask: "0001", strictName: true })).toThrow(/This export is for/);
  });

  it("negates credit card registers so charges are negative and money owed is a negative balance", () => {
    const text = [
      ",Date,Transaction Type,Num,Name,Memo/Description,Split,Amount,Balance",
      "Meridian Business Card (2055),,,,,,,,",
      '   Beginning Balance,,,,,,,,"4,812.60"',
      ",11/02/2026,Credit Card Expense,,,COFFEE,Meals,18.90,\"4,831.50\"",
      ",11/09/2026,Credit Card Payment,,,AUTOPAY,Operating Checking (4471),\"-4,300.00\",531.50",
      "Total for Meridian Business Card (2055),,,,,,,\"-$4,281.10\",",
    ].join("\n");
    const reg = parseQboRegister(text, { kind: "detail", accountType: "credit_card", accountNames: ["Meridian Business Card (2055)"], accountMask: "2055", strictName: true });
    expect(reg.rows.map((r) => r.amount_cents)).toEqual([-1890, 430000]);
    expect(reg.rows.map((r) => r.balance_cents)).toEqual([-483150, -53150]);
    expect(reg.beginning_balance_cents).toBe(-481260);
    // No Clr column: QBO rows are taken as cleared.
    expect(reg.rows.every((r) => r.cleared_status === "cleared")).toBe(true);
    expect(reg.issues.filter((i) => i.severity === "review")).toEqual([]);
  });

  it("reads Debit and Credit columns as debit minus credit", () => {
    const text = [
      ",Date,Transaction Type,Num,Name,Memo/Description,Split,Debit,Credit,Balance",
      "Operating Checking (4471),,,,,,,,,",
      ",11/02/2026,Expense,,,RENT,Rent,,\"3,200.00\",\"6,800.00\"",
      ",11/03/2026,Deposit,,,ROYALTY,Royalty Income,\"1,250.50\",,\"8,050.50\"",
    ].join("\n");
    const reg = parseQboRegister(text, checking);
    expect(reg.rows.map((r) => r.amount_cents)).toEqual([-320000, 125050]);
    expect(reg.beginning_balance_cents).toBeNull();
    expect(reg.ending_balance_cents).toBe(805050);
  });

  it("flags an export whose own arithmetic is off", () => {
    const broken = DETAIL.replace('"6,800.00"', '"6,900.00"').replace('"-$5,749.50"', '"-$5,000.00"');
    const reg = parseQboRegister(broken, checking);
    const notes = reg.issues.filter((i) => i.severity === "review").map((i) => i.note);
    expect(notes.some((n) => /TD-4471-261102-01 .* off by 100\.00/.test(n))).toBe(true);
    expect(notes.some((n) => /total for this register is \(5,000\.00\) but its rows add up to \(5,749\.50\)/.test(n))).toBe(true);
  });

  it("rejects a file that is not a register export", () => {
    expect(() => parseQboRegister("Date,Description,Amount\n11/02/2026,RENT,-5.00", checking)).toThrow(/Transaction Type/);
  });
});

describe("parseQboRegister: Transaction List by Date", () => {
  const LIST = [
    "Vance Music LLC",
    "Transaction List by Date",
    "November 2026",
    "",
    "Date,Transaction Type,Num,Posting,Name,Memo/Description,Account,Split,Amount",
    "11/02/2026,Expense,,Yes,,RENT,Operating Checking (4471),Rent,\"-3,200.00\"",
    "11/03/2026,Deposit,,Yes,,ROYALTY,Operating Checking (4471),Royalty Income,\"1,250.50\"",
    "11/04/2026,Estimate,1001,No,Client,QUOTE,Operating Checking (4471),Services,500.00",
    "11/09/2026,Credit Card Payment,,Yes,,AUTOPAY,Meridian Business Card (2055),Operating Checking (4471),\"4,300.00\"",
    "11/10/2026,Expense,,Yes,,FEE,Reserve Savings (9902),Bank Fees,-5.00",
  ].join("\n");
  const opts = { ...checking, kind: "list" as const };

  it("keeps the rows for the selected account and never sets a balance", () => {
    const reg = parseQboRegister(LIST, opts);
    expect(reg.rows.map((r) => [r.row_ref, r.amount_cents])).toEqual([
      ["TL-4471-261102-01", -320000],
      ["TL-4471-261103-01", 125050],
    ]);
    expect(reg.ending_balance_cents).toBeNull();
    expect(registerBalanceAsOf(reg, "2026-11-30")).toBeNull();
    const notes = reg.issues.map((i) => i.note).join("\n");
    expect(notes).toMatch(/carries no register balance/);
    expect(notes).toMatch(/1 row lists this account only in the Split column/);
    expect(notes).toMatch(/1 non-posting row was skipped/);
  });

  it("needs the Account column", () => {
    expect(() => parseQboRegister("Date,Transaction Type,Num,Name,Amount\n11/02/2026,Expense,,,-5.00", opts)).toThrow(/no Account column/);
  });
});

describe("parseQboReport", () => {
  const PNL = [
    "Vance Music LLC",
    "Profit and Loss",
    "November 2026",
    "",
    ",Nov 2026,Jan - Nov 2026 (YTD)",
    "Income,,",
    '   Royalty Income,"15,630.00","171,400.00"',
    "   Merchandise Income,",
    '      Online Store,"2,000.00","20,000.00"',
    '      Tour Table,"1,240.00","14,110.00"',
    '   Total Merchandise Income,"$3,240.00","$34,110.00"',
    '   Total Income,"$18,870.00","$205,510.00"',
    "Cost of Goods Sold,,",
    '   Commissions,"1,785.00","18,905.00"',
    '   Total Cost of Goods Sold,"$1,785.00","$18,905.00"',
    'Gross Profit,"$17,085.00","$186,605.00"',
    "Expenses,,",
    '   Rent,"3,200.00","35,200.00"',
    "   Meals,-61.75,\"1,904.30\"",
    '   Total Expenses,"$3,138.25","$37,104.30"',
    'Net Operating Income,"$13,946.75","$149,500.70"',
    "Other Income,,",
    "   Interest Income,31.18,338.40",
    "   Total Other Income,$31.18,$338.40",
    "Net Other Income,$31.18,$338.40",
    'Net Income,"$13,977.93","$149,839.10"',
    "",
    '"Monday, Dec 21, 2026 09:00:00 AM GMT-5 - Cash Basis"',
  ].join("\n");

  it("reads P&L sections, sub-accounts, the month column and the year to date column", () => {
    const r = parseQboReport(PNL, { report: "pnl", period: "2026-11" });
    expect(r.title_period).toBe("2026-11");
    expect(r.amount_column).toBe("Nov 2026");
    expect(r.ytd_column).toBe("Jan - Nov 2026 (YTD)");
    expect(r.lines.map((l) => [l.section, l.account_name, l.amount_cents, l.ytd_cents, l.sort_order])).toEqual([
      ["Income", "Royalty Income", 1563000, 17140000, 0],
      ["Income", "Merchandise Income:Online Store", 200000, 2000000, 1],
      ["Income", "Merchandise Income:Tour Table", 124000, 1411000, 2],
      ["Cost of Goods Sold", "Commissions", 178500, 1890500, 3],
      ["Expenses", "Rent", 320000, 3520000, 4],
      ["Expenses", "Meals", -6175, 190430, 5],
      ["Other Income", "Interest Income", 3118, 33840, 6],
    ]);
    expect(r.section_totals).toEqual({ Income: 1887000, "Cost of Goods Sold": 178500, Expenses: 313825, "Other Income": 3118 });
    expect(r.issues).toEqual([]);
    expect(r.lines[0].source_row).toBe(7);
  });

  it("flags totals in the file that its lines do not support", () => {
    const off = PNL.replace('"$18,870.00"', '"$18,880.00"').replace('Net Income,"$13,977.93"', 'Net Income,"$14,000.00"');
    const r = parseQboReport(off, { report: "pnl", period: "2026-11" });
    const notes = r.issues.map((i) => i.note);
    expect(notes.some((n) => /"Total Income" is 18,880\.00 in the file but its lines add up to 18,870\.00/.test(n))).toBe(true);
    expect(notes.some((n) => /Net Income is 14,000\.00 in the file but the lines give 13,977\.93: a difference of 22\.07/.test(n))).toBe(true);
    // The lines themselves are untouched.
    expect(r.section_totals.Income).toBe(1887000);
  });

  it("reads a single Total column and warns when the title is a range", () => {
    const single = ["Co", "Profit and Loss", "January - November 2026", "", ",Total", "Income,", "   Sales,100.00", "   Total Income,$100.00", "Net Income,$100.00"].join("\n");
    const r = parseQboReport(single, { report: "pnl", period: "2026-11" });
    expect(r.lines).toEqual([{ source_row: 7, section: "Income", account_name: "Sales", amount_cents: 10000, ytd_cents: null, sort_order: 0 }]);
    expect(r.title_period).toBeNull();
    expect(r.title_is_range).toBe(true);
    expect(r.issues.some((i) => /covers a range/.test(i.note))).toBe(true);
  });

  const BS = [
    "Vance Music LLC",
    "Balance Sheet",
    '"As of November 30, 2026"',
    "",
    ",Total",
    "ASSETS,",
    "   Current Assets,",
    "      Bank Accounts,",
    '         Operating Checking (4471),"190,634.30"',
    '      Total Bank Accounts,"$190,634.30"',
    "      Other Current Assets,",
    '         Due from MV Touring,"15,000.00"',
    '      Total Other Current Assets,"$15,000.00"',
    '   Total Current Assets,"$205,634.30"',
    'TOTAL ASSETS,"$205,634.30"',
    "LIABILITIES AND EQUITY,",
    "   Liabilities,",
    "      Current Liabilities,",
    "         Credit Cards,",
    '            Meridian Business Card (2055),"3,103.89"',
    '         Total Credit Cards,"$3,103.89"',
    '      Total Current Liabilities,"$3,103.89"',
    '   Total Liabilities,"$3,103.89"',
    "   Equity,",
    '      Owner Draws,"-84,000.00"',
    '      Retained Earnings,"286,530.41"',
    '   Total Equity,"$202,530.41"',
    'TOTAL LIABILITIES AND EQUITY,"$205,634.30"',
  ].join("\n");

  it("reads a balance sheet through QBO's grouping rows", () => {
    const r = parseQboReport(BS, { report: "balance_sheet", period: "2026-11" });
    expect(r.title_period).toBe("2026-11");
    expect(r.lines.map((l) => [l.section, l.account_name, l.amount_cents])).toEqual([
      ["Assets", "Operating Checking (4471)", 19063430],
      ["Assets", "Due from MV Touring", 1500000],
      ["Liabilities", "Meridian Business Card (2055)", 310389],
      ["Equity", "Owner Draws", -8400000],
      ["Equity", "Retained Earnings", 28653041],
    ]);
    expect(r.lines.every((l) => l.ytd_cents === null)).toBe(true);
    expect(r.issues).toEqual([]);
  });

  it("reports a balance sheet that does not balance, to the cent", () => {
    const r = parseQboReport(BS.replace('"286,530.41"', '"286,530.40"').replace('"$202,530.41"', '"$202,530.40"'), { report: "balance_sheet" });
    expect(r.issues.some((i) => /does not balance: assets 205,634\.30, liabilities and equity 205,634\.29, a difference of 0\.01/.test(i.note))).toBe(true);
  });

  it("rejects the wrong report type and files with no lines", () => {
    expect(() => parseQboReport(BS, { report: "pnl" })).toThrow(/is a Balance Sheet/);
    expect(() => parseQboReport(PNL, { report: "balance_sheet" })).toThrow(/is a Profit and Loss/);
    expect(() => parseQboReport("Date,Description,Amount\n11/02/2026,RENT,-5.00", { report: "pnl" })).toThrow(ParseError);
  });
});

describe("parseQboAccountList", () => {
  it("reads accounts with their type and whether they sit on the balance sheet", () => {
    const text = [
      "Vance Music LLC",
      "Account List",
      "",
      "Account #,Account,Type,Detail Type,Description,Balance",
      "1010,Royalty Income,Income,Service/Fee Income,,",
      "1200,Rent,Expenses,Rent or Lease of Buildings,,",
      '1330,Operating Checking (4471),Bank,Checking,,"190,634.30"',
      "000123456789,Reserve Savings (9902),Bank,Savings,,",
      ",Commissions,Cost of Goods Sold,,,",
      ",Owner Draws,Equity,Owner's Equity,,",
      ",Interest Income,Other Income,,,",
      ",Interest Expense,Other Expense,,,",
      "1010,royalty income,Income,,,",
    ].join("\n");
    const list = parseQboAccountList(text);
    expect(list.company).toBe("Vance Music LLC");
    expect(list.accounts.map((a) => [a.name, a.account_type, a.detail_type, a.number, a.is_balance_sheet])).toEqual([
      ["Royalty Income", "Income", "Service/Fee Income", "1010", false],
      ["Rent", "Expenses", "Rent or Lease of Buildings", "1200", false],
      ["Operating Checking (4471)", "Bank", "Checking", "1330", true],
      ["Reserve Savings (9902)", "Bank", "Savings", null, true],
      ["Commissions", "Cost of Goods Sold", null, null, false],
      ["Owner Draws", "Equity", "Owner's Equity", null, true],
      ["Interest Income", "Other Income", null, null, false],
      ["Interest Expense", "Other Expense", null, null, false],
    ]);
    const notes = list.issues.map((i) => i.note).join("\n");
    expect(notes).toMatch(/"royalty income" is listed twice/);
    expect(notes).toMatch(/1 account number is longer than a ledger number and was not stored/);
  });

  it("classifies QBO account types", () => {
    for (const t of ["Income", "Other Income", "Expenses", "Other Expense", "Cost of Goods Sold"]) expect(isBalanceSheetType(t)).toBe(false);
    for (const t of ["Bank", "Credit Card", "Equity", "Fixed Assets", "Other Current Assets", "Other Current Liabilities", "Long Term Liabilities", "Accounts Receivable", "Accounts Payable"]) {
      expect(isBalanceSheetType(t)).toBe(true);
    }
  });

  it("rejects a file without Account and Type columns", () => {
    expect(() => parseQboAccountList("Date,Amount\n1,2")).toThrow(ParseError);
  });
});
