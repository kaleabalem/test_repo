import { describe, expect, it } from "vitest";

import { ParseError } from "../csv";
import { parseStatementCsv } from "../statement-csv";

const bank = { accountType: "checking" as const };
const card = { accountType: "credit_card" as const };

describe("parseStatementCsv: bank accounts", () => {
  it("reads a signed Amount column and derives both balances from the Balance column", () => {
    const text = [
      "Posting Date,Description,Amount,Balance",
      "11/02/2026,ACH DEBIT RENT,-3200.00,6800.00",
      '11/03/2026,"DEPOSIT, MOBILE","1,250.50",8050.50',
      "11/05/2026,CHECK 1044,(100.00),7950.50",
    ].join("\n");
    const s = parseStatementCsv(text, bank);
    expect(s.lines.map((l) => [l.line_no, l.posted_date, l.amount_cents, l.running_balance_cents])).toEqual([
      [1, "2026-11-02", -320000, 680000],
      [2, "2026-11-03", 125050, 805050],
      [3, "2026-11-05", -10000, 795050],
    ]);
    expect(s.lines[1].description).toBe("DEPOSIT, MOBILE");
    expect(s.opening_balance_cents).toBe(1000000);
    expect(s.ending_balance_cents).toBe(795050);
    expect(s.balance_source).toBe("balance_column");
    expect(s.foot).toMatchObject({ checked: true, balances_foot: true, foot_variance_cents: 0 });
    expect(s.issues.filter((i) => i.severity === "review")).toEqual([]);
    expect(s.lines[0].source_row).toBe(2);
  });

  it("reads separate Debit and Credit columns as credit minus debit", () => {
    const text = [
      "Date,Memo,Check Number,Withdrawals,Deposits,Running Balance",
      "2026-11-02,RENT,,3200.00,,6800.00",
      "2026-11-03,DEPOSIT,,,1250.50,8050.50",
      "2026-11-05,CHECK,#1044,100.00,,7950.50",
    ].join("\n");
    const s = parseStatementCsv(text, bank);
    expect(s.lines.map((l) => l.amount_cents)).toEqual([-320000, 125050, -10000]);
    expect(s.lines[2].check_number).toBe("1044");
    expect(s.foot.balances_foot).toBe(true);
    expect(s.sign_rule).toMatch(/credit minus debit/);
  });

  it("handles a layout with extra columns, a Details column and a check or slip column", () => {
    const text = [
      "Details,Posting Date,Description,Amount,Type,Balance,Check or Slip #",
      "DEBIT,11/04/2026,GUSTO PAYROLL,-876.42,ACH_DEBIT,9123.58,",
      "CHECK,11/05/2026,CHECK 1044,-210.00,CHECK_PAID,8913.58,1044",
      "CREDIT,11/06/2026,ROYALTY PMT,500.00,ACH_CREDIT,9413.58,",
    ].join("\n");
    const s = parseStatementCsv(text, bank);
    expect(s.lines.map((l) => l.description)).toEqual(["GUSTO PAYROLL", "CHECK 1044", "ROYALTY PMT"]);
    expect(s.lines.map((l) => l.amount_cents)).toEqual([-87642, -21000, 50000]);
    expect(s.lines[1].check_number).toBe("1044");
    expect(s.opening_balance_cents).toBe(1000000);
  });

  it("puts a newest-first download in date order", () => {
    const text = [
      "Date,Description,Amount,Balance",
      "11/05/2026,CHECK 1044,-100.00,7950.50",
      "11/03/2026,DEPOSIT,1250.50,8050.50",
      "11/02/2026,RENT,-3200.00,6800.00",
    ].join("\n");
    const s = parseStatementCsv(text, bank);
    expect(s.reversed).toBe(true);
    expect(s.lines.map((l) => l.posted_date)).toEqual(["2026-11-02", "2026-11-03", "2026-11-05"]);
    expect(s.opening_balance_cents).toBe(1000000);
    expect(s.ending_balance_cents).toBe(795050);
    expect(s.foot.balances_foot).toBe(true);
  });

  it("uses a Type column when every amount is unsigned", () => {
    const text = ["Date,Description,Type,Amount", "11/02/2026,RENT,Debit,3200.00", "11/03/2026,DEPOSIT,Credit,1250.50"].join("\n");
    const s = parseStatementCsv(text, bank);
    expect(s.lines.map((l) => l.amount_cents)).toEqual([-320000, 125050]);
    expect(s.sign_rule).toMatch(/Type/);
  });

  it("flags unsigned amounts that nothing in the file can sign", () => {
    const text = ["Date,Description,Amount", "11/02/2026,RENT,3200.00", "11/03/2026,DEPOSIT,1250.50"].join("\n");
    const s = parseStatementCsv(text, bank);
    expect(s.lines.map((l) => l.amount_cents)).toEqual([320000, 125050]);
    expect(s.issues.some((i) => i.severity === "review" && /cannot be told/.test(i.note))).toBe(true);
  });

  it("takes balances from summary rows and reports a statement that does not foot, to the cent", () => {
    const text = [
      "First Harbor Bank",
      "Statement Period,11/01/2026 to 11/30/2026",
      "Beginning Balance,10000.00",
      "Ending Balance,7950.00",
      "",
      "Date,Description,Debit,Credit",
      "11/02/2026,RENT,3200.00,",
      "11/03/2026,DEPOSIT,,1250.50",
      "11/05/2026,CHECK 1044,100.00,",
    ].join("\n");
    const s = parseStatementCsv(text, bank);
    expect(s.opening_balance_cents).toBe(1000000);
    expect(s.ending_balance_cents).toBe(795000);
    expect(s.balance_source).toBe("summary_rows");
    expect(s.stated_start_date).toBe("2026-11-01");
    expect(s.stated_end_date).toBe("2026-11-30");
    // 10,000.00 - 3,200.00 + 1,250.50 - 100.00 = 7,950.50, the file says 7,950.00.
    expect(s.foot).toMatchObject({ checked: true, balances_foot: false, foot_variance_cents: -50, expected_ending_cents: 795050 });
    // Nothing was adjusted to make it foot.
    expect(s.lines.reduce((t, l) => t + l.amount_cents, 0)).toBe(-204950);
    expect(s.lines).toHaveLength(3);
  });

  it("reports missing balances instead of inventing them", () => {
    const text = ["Date,Description,Amount", "11/02/2026,RENT,-3200.00", "11/03/2026,DEPOSIT,1250.50"].join("\n");
    const s = parseStatementCsv(text, bank);
    expect(s.opening_balance_cents).toBeNull();
    expect(s.ending_balance_cents).toBeNull();
    expect(s.balance_source).toBe("none");
    expect(s.foot).toMatchObject({ checked: false, balances_foot: null, foot_variance_cents: null });
    expect(s.issues.some((i) => /no opening or ending balance/.test(i.note))).toBe(true);
  });

  it("leaves out rows it cannot read and says which", () => {
    const text = [
      "Date,Description,Amount,Balance",
      "11/02/2026,RENT,-3200.00,6800.00",
      "11/03/2026,PENDING HOLD,,6800.00",
      "not a date,MYSTERY,-5.00,",
      "Total,,-3205.00,",
      "11/05/2026,CHECK,-100.00,6700.00",
    ].join("\n");
    const s = parseStatementCsv(text, bank);
    expect(s.lines).toHaveLength(2);
    const notes = s.issues.map((i) => i.note).join("\n");
    expect(notes).toMatch(/File row 3 .* no readable amount/);
    expect(notes).toMatch(/File row 4 .* could not be read/);
    expect(notes).toMatch(/1 total row was skipped/);
  });

  it("reports a running balance that does not follow from the line above", () => {
    const text = [
      "Date,Description,Amount,Balance",
      "11/02/2026,RENT,-3200.00,6800.00",
      "11/03/2026,DEPOSIT,1250.50,8050.50",
      "11/05/2026,CHECK,-100.00,7900.50",
    ].join("\n");
    const s = parseStatementCsv(text, bank);
    const issue = s.issues.find((i) => /does not follow/.test(i.note));
    expect(issue).toMatchObject({ line_no: 3, severity: "review" });
    expect(issue?.note).toMatch(/\(50\.00\)/);
  });

  it("reads day-first dates when the file can only be read that way", () => {
    const text = ["Date,Description,Amount", "25/11/2026,RENT,-10.00", "02/11/2026,FEE,-1.00"].join("\n");
    const s = parseStatementCsv(text, bank);
    expect(s.lines.map((l) => l.posted_date)).toEqual(["2026-11-02", "2026-11-25"]);
  });

  it("rejects a file without recognizable columns or without rows", () => {
    expect(() => parseStatementCsv("a,b,c\n1,2,3", bank)).toThrow(ParseError);
    expect(() => parseStatementCsv("Date,Description,Amount\n", bank)).toThrow(/No transactions/);
    expect(() => parseStatementCsv("   ", bank)).toThrow(/empty/);
  });
});

describe("parseStatementCsv: credit cards", () => {
  it("negates purchases listed as positive when payment rows show the convention", () => {
    const text = [
      "Transaction Date,Post Date,Description,Category,Amount",
      "11/02/2026,11/03/2026,SQ *LOW TIDE COFFEE,Food,18.90",
      "11/04/2026,11/05/2026,DELTA AIR LINES,Travel,318.44",
      "11/09/2026,11/09/2026,AUTOPAY PAYMENT - THANK YOU,Payment,-4300.00",
    ].join("\n");
    const s = parseStatementCsv(text, card);
    expect(s.lines.map((l) => l.amount_cents)).toEqual([-1890, -31844, 430000]);
    // Post Date wins over Transaction Date.
    expect(s.lines[0].posted_date).toBe("2026-11-03");
    expect(s.sign_rule).toMatch(/payment rows are negative/);
    expect(s.issues.filter((i) => /sign convention/.test(i.note))).toEqual([]);
  });

  it("keeps purchases listed as negative", () => {
    const text = ["Date,Description,Amount", "11/02/2026,COFFEE,-18.90", "11/09/2026,PAYMENT THANK YOU,4300.00"].join("\n");
    const s = parseStatementCsv(text, card);
    expect(s.lines.map((l) => l.amount_cents)).toEqual([-1890, 430000]);
  });

  it("uses the Balance column and stores what is owed as a negative balance", () => {
    const text = [
      "Previous Balance,4812.60",
      "New Balance,849.94",
      "Date,Description,Amount,Balance",
      "11/02/2026,COFFEE,18.90,4831.50",
      "11/04/2026,AIRFARE,318.44,5149.94",
      "11/09/2026,ONLINE TRANSFER,-4300.00,849.94",
    ].join("\n");
    const s = parseStatementCsv(text, card);
    expect(s.lines.map((l) => l.amount_cents)).toEqual([-1890, -31844, 430000]);
    expect(s.lines.map((l) => l.running_balance_cents)).toEqual([-483150, -514994, -84994]);
    expect(s.opening_balance_cents).toBe(-481260);
    expect(s.ending_balance_cents).toBe(-84994);
    expect(s.foot.balances_foot).toBe(true);
    expect(s.sign_rule).toMatch(/Balance column/);
  });

  it("reads Debit and Credit columns the same way as a bank account", () => {
    const text = ["Date,Description,Debit,Credit", "11/02/2026,COFFEE,18.90,", "11/09/2026,PAYMENT,,4300.00"].join("\n");
    const s = parseStatementCsv(text, card);
    expect(s.lines.map((l) => l.amount_cents)).toEqual([-1890, 430000]);
  });

  it("follows an explicit choice over what the file suggests", () => {
    const text = ["Date,Description,Amount", "11/02/2026,COFFEE,18.90", "11/04/2026,AIRFARE,318.44"].join("\n");
    expect(parseStatementCsv(text, { ...card, cardAmounts: "purchases_negative" }).lines.map((l) => l.amount_cents)).toEqual([1890, 31844]);
    expect(parseStatementCsv(text, { ...card, cardAmounts: "purchases_positive" }).lines.map((l) => l.amount_cents)).toEqual([-1890, -31844]);
  });

  it("flags the statement when only the common sign suggests the convention", () => {
    const text = ["Date,Description,Amount", "11/02/2026,COFFEE,18.90", "11/04/2026,AIRFARE,318.44"].join("\n");
    const s = parseStatementCsv(text, card);
    expect(s.lines.map((l) => l.amount_cents)).toEqual([-1890, -31844]);
    expect(s.issues.some((i) => i.severity === "review" && /sign convention/.test(i.note))).toBe(true);
  });

  it("signs each row from the Type column when every amount carries the same sign", () => {
    const text = [
      "Account ending in 4418",
      "Statement Period,11/21/2026 to 12/20/2026",
      "Previous Balance,1186.09",
      "New Balance,1082.16",
      "",
      "Transaction Date,Posted Date,Description,Type,Amount",
      "11/22/2026,11/23/2026,ADOBE *CREATIVE CLOUD,Sale,59.99",
      "11/27/2026,11/28/2026,DELTA AIR 0062341178802,Sale,412.60",
      "12/01/2026,12/01/2026,WEWORK MEMBERSHIP DEC,Sale,624.57",
      "12/03/2026,12/03/2026,PAYMENT THANK YOU,Payment,1186.09",
      "12/15/2026,12/15/2026,REFUND FIGMA INC,Refund,15.00",
    ].join("\n");
    const s = parseStatementCsv(text, card);
    expect(s.lines.map((l) => l.amount_cents)).toEqual([-5999, -41260, -62457, 118609, 1500]);
    expect(s.opening_balance_cents).toBe(-118609);
    expect(s.ending_balance_cents).toBe(-108216);
    expect(s.foot).toMatchObject({ checked: true, balances_foot: true, foot_variance_cents: 0 });
    expect(s.sign_rule).toMatch(/"Type" column tells purchases from payments/);
    expect(s.issues.filter((i) => i.severity === "review")).toEqual([]);
    // The Type column still decides when the uploader states a convention: it is the stronger evidence.
    expect(parseStatementCsv(text, { ...card, cardAmounts: "purchases_negative" }).lines.map((l) => l.amount_cents)).toEqual([-5999, -41260, -62457, 118609, 1500]);
  });

  it("refuses to guess when same-sign amounts include a payment and no column tells them apart", () => {
    const text = ["Date,Description,Amount", "11/02/2026,COFFEE,18.90", "11/04/2026,AIRFARE,318.44", "11/09/2026,PAYMENT THANK YOU,4300.00"].join("\n");
    expect(() => parseStatementCsv(text, card)).toThrow(ParseError);
    expect(() => parseStatementCsv(text, card)).toThrow(/file row 4 reads as a payment or refund/);

    // The uploader can state the convention. The row is then imported as stated and flagged.
    const stated = parseStatementCsv(text, { ...card, cardAmounts: "purchases_positive" });
    expect(stated.lines.map((l) => l.amount_cents)).toEqual([-1890, -31844, -430000]);
    expect(stated.issues.some((i) => i.severity === "review" && /File row 4 reads as a payment or refund/.test(i.note))).toBe(true);
  });
});
