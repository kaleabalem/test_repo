import { describe, expect, it } from "vitest";

import { decodeText, looksDayFirst, money, parseDate, readRows } from "../csv";
import { detectDocType, detectPeriod, statedAccountMasks } from "../detect";
import { acceptedKinds, DIRECT_UPLOAD_BYTES, fileKind, isOwnStagedPath, MAX_UPLOAD_BYTES, needsAccount, needsPeriod, safeFileName, stagedFileName, uploadLimit } from "../doc-types";
import { footCheck } from "../foot";

describe("csv helpers", () => {
  it("parses the date formats banks and QBO write", () => {
    expect(parseDate("11/02/2026")).toBe("2026-11-02");
    expect(parseDate("11/2/26")).toBe("2026-11-02");
    expect(parseDate("2026-11-02")).toBe("2026-11-02");
    expect(parseDate("2026-11-02T08:00:00Z")).toBe("2026-11-02");
    expect(parseDate("11/02/2026 08:15 AM")).toBe("2026-11-02");
    expect(parseDate("Nov 2, 2026")).toBe("2026-11-02");
    expect(parseDate("November 2 2026")).toBe("2026-11-02");
    expect(parseDate("02-Nov-2026")).toBe("2026-11-02");
    expect(parseDate("25/11/2026", { dayFirst: true })).toBe("2026-11-25");
  });

  it("returns null instead of guessing a date", () => {
    expect(parseDate("")).toBeNull();
    expect(parseDate("13/45/2026")).toBeNull();
    expect(parseDate("02/30/2026")).toBeNull();
    expect(parseDate("Beginning Balance")).toBeNull();
    expect(parseDate("Total")).toBeNull();
  });

  it("detects day-first files only when the dates prove it", () => {
    expect(looksDayFirst(["25/11/2026", "02/11/2026"])).toBe(true);
    expect(looksDayFirst(["11/25/2026", "11/02/2026"])).toBe(false);
    expect(looksDayFirst(["02/11/2026", "03/11/2026"])).toBe(false);
  });

  it("reads money as integer cents", () => {
    expect(money("1,234.56")).toBe(123456);
    expect(money("(1,234.56)")).toBe(-123456);
    expect(money("-$0.05")).toBe(-5);
    expect(money("$12")).toBe(1200);
    expect(money("")).toBeNull();
    expect(money("-")).toBeNull();
    expect(money("n/a")).toBeNull();
  });

  it("keeps file row numbers and handles tabs, semicolons and a byte order mark", () => {
    const rows = readRows("\uFEFFTitle\n\nDate\tAmount\n11/02/2026\t5.00\n");
    expect(rows[0]).toEqual(["Title"]);
    expect(rows[2]).toEqual(["Date", "Amount"]);
    expect(rows[3]).toEqual(["11/02/2026", "5.00"]);
    expect(readRows("Date;Amount\n11/02/2026;5.00")[1]).toEqual(["11/02/2026", "5.00"]);
    expect(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, 0x41]))).toBe("A");
  });
});

describe("footCheck", () => {
  it("foots when opening plus the lines equals ending", () => {
    expect(footCheck(1000, 1300, [500, -200])).toEqual({
      checked: true,
      balances_foot: true,
      foot_variance_cents: 0,
      sum_cents: 300,
      line_count: 2,
      expected_ending_cents: 1300,
    });
  });

  it("reports the exact variance and never adjusts", () => {
    const amounts = [500, -200];
    const result = footCheck(1000, 1301, amounts);
    expect(result).toMatchObject({ checked: true, balances_foot: false, foot_variance_cents: 1, expected_ending_cents: 1300 });
    expect(amounts).toEqual([500, -200]);
    expect(footCheck(-481260, -836742, [-355482 + 1])).toMatchObject({ balances_foot: false, foot_variance_cents: -1 });
  });

  it("does not check without both balances", () => {
    expect(footCheck(null, 1300, [300])).toMatchObject({ checked: false, balances_foot: null, foot_variance_cents: null, expected_ending_cents: null });
    expect(footCheck(1000, null, [300])).toMatchObject({ checked: false, balances_foot: null, expected_ending_cents: 1300 });
    expect(footCheck(0, 0, [])).toMatchObject({ checked: true, balances_foot: true });
  });
});

describe("detectDocType", () => {
  it("reads QBO report titles", () => {
    expect(detectDocType("export.csv", "Vance Music LLC\nTransaction Detail by Account\nNovember 2026\n").doc_type).toBe("qbo_transaction_detail");
    expect(detectDocType("export.csv", "Co\nTransaction List by Date\n").doc_type).toBe("qbo_transaction_list");
    expect(detectDocType("export.csv", "Co\nProfit and Loss\nNovember 2026\n").doc_type).toBe("qbo_pnl");
    expect(detectDocType("export.csv", 'Co\nBalance Sheet\n"As of November 30, 2026"\n').doc_type).toBe("qbo_balance_sheet");
    expect(detectDocType("export.csv", "Co\nAccount List\n\nAccount,Type,Detail Type\n")).toMatchObject({ doc_type: "qbo_account_list", confidence: "high" });
  });

  it("reads column headers when there is no title", () => {
    expect(detectDocType("download.csv", "Date,Transaction Type,Num,Name,Memo/Description,Split,Amount,Balance\n").doc_type).toBe("qbo_transaction_detail");
    expect(detectDocType("download.csv", "Date,Transaction Type,Num,Posting,Name,Memo/Description,Account,Split,Amount\n").doc_type).toBe("qbo_transaction_list");
    expect(detectDocType("download.csv", "Posting Date,Description,Amount,Balance\n11/02/2026,RENT,-5.00,10.00\n").doc_type).toBe("bank_statement");
    expect(detectDocType("amex-activity.csv", "Date,Description,Amount\n11/02/2026,COFFEE,5.00\n").doc_type).toBe("card_statement");
    expect(detectDocType("download.csv", "Date,Description,Withdrawals,Deposits\n").doc_type).toBe("bank_statement");
  });

  it("falls back to the file name", () => {
    expect(detectDocType("First-Harbor_statement_4471_2026-11.pdf")).toMatchObject({ doc_type: "bank_statement", mask_hints: ["4471"] });
    expect(detectDocType("Meridian card statement 2055.pdf").doc_type).toBe("card_statement");
    expect(detectDocType("Invoice 1182 Tessellate.pdf").doc_type).toBe("invoice");
    expect(detectDocType("Portland settlement.pdf").doc_type).toBe("settlement");
    expect(detectDocType("wire confirmation.pdf").doc_type).toBe("wire_confirmation");
    expect(detectDocType("loan amortization.xlsx").doc_type).toBe("loan_schedule");
    expect(detectDocType("Screenshot 2026-12-01.png").doc_type).toBe("screenshot");
    expect(detectDocType("notes.docx")).toMatchObject({ doc_type: "other", confidence: "low" });
  });

  it("offers last 4 hints but never a year", () => {
    expect(detectDocType("stmt_2026_4471.csv").mask_hints).toEqual(["4471"]);
    expect(detectDocType("x.csv", "Operating Checking (4471)\nAccount ending in 9902\n").mask_hints.sort()).toEqual(["4471", "9902"]);
  });

  it("reads stated accounts from the title rows only", () => {
    expect(statedAccountMasks("First Harbor Bank\nAccount,Operating Checking ...4471\nStatement Period,11/01/2026 to 11/30/2026\n")).toEqual(["4471"]);
    expect(statedAccountMasks("Account xxxx2055\n")).toEqual(["2055"]);
    // No account is stated by a bare column row, a year or a balance.
    expect(statedAccountMasks("Date,Description,Amount,Balance\n11/02/2026,RENT 2026,-3200.00,1811.20\n")).toEqual([]);
    // Transaction rows below the title rows often name other accounts and are not read.
    const rows = ["Date,Description,Amount", ...Array.from({ length: 8 }, (_, i) => `11/0${i + 1}/2026,FEE,-1.00`), "11/09/2026,CARD AUTOPAY ...2055,-4300.00"];
    expect(statedAccountMasks(rows.join("\n"))).toEqual([]);
  });

  it("finds a period in a file name", () => {
    expect(detectPeriod("Checking_4471_2026-11.csv")).toBe("2026-11");
    expect(detectPeriod("Statement Nov 2026.pdf")).toBe("2026-11");
    expect(detectPeriod("statement.pdf")).toBeNull();
  });
});

describe("doc type facts", () => {
  it("knows which types need an account and a month", () => {
    expect(needsAccount("bank_statement")).toBe(true);
    expect(needsAccount("qbo_transaction_detail")).toBe(true);
    expect(needsAccount("qbo_pnl")).toBe(false);
    expect(needsPeriod("qbo_balance_sheet")).toBe(true);
    expect(needsPeriod("qbo_account_list")).toBe(false);
    expect(needsPeriod("invoice")).toBe(false);
  });

  it("classifies files and cleans names for storage", () => {
    expect(fileKind("a.PDF")).toBe("pdf");
    expect(fileKind("a.csv")).toBe("csv");
    expect(fileKind("a.png")).toBe("image");
    expect(fileKind("a.xlsx")).toBe("other");
    expect(acceptedKinds("qbo_pnl")).toEqual(["csv"]);
    expect(acceptedKinds("card_statement")).toEqual(["csv", "pdf"]);
    expect(safeFileName("../../My Statement (Nov).pdf")).toBe("My-Statement-Nov-.pdf");
    expect(safeFileName("///")).toBe("file");
  });
});

describe("files sent straight to storage", () => {
  const me = "3f0c2a9e-1b7d-4c55-9a51-0d6f7e2b8c11";
  const other = "7a1e5c02-66f4-4d0b-8f3a-b2c9d4e5f601";
  const id = "0b9d6f3c-2a47-4e18-b5c1-9e7f4a2d6c33";

  it("accepts only a file in the user's own incoming folder", () => {
    expect(isOwnStagedPath(`incoming/${me}/${id}/statement.pdf`, me)).toBe(true);
    expect(isOwnStagedPath(`incoming/${other}/${id}/statement.pdf`, me)).toBe(false);
    expect(isOwnStagedPath(`documents/${me}/${id}/statement.pdf`, me)).toBe(false);
    expect(isOwnStagedPath(`incoming/${me}/statement.pdf`, me)).toBe(false);
    expect(isOwnStagedPath(`incoming/${me}/${id}/sub/statement.pdf`, me)).toBe(false);
    expect(isOwnStagedPath(`incoming/${me}/../${me}/${id}/statement.pdf`, me)).toBe(false);
    expect(isOwnStagedPath(`incoming/${me}/${id}/..`, me)).toBe(false);
    expect(isOwnStagedPath(`incoming/${me}/${id}/.hidden`, me)).toBe(false);
    expect(isOwnStagedPath(`incoming/${me}/not-a-random-id/statement.pdf`, me)).toBe(false);
    expect(isOwnStagedPath(`incoming/${me}/${id}/has space.pdf`, me)).toBe(false);
    expect(isOwnStagedPath("", me)).toBe(false);
  });

  it("gives every file name a storage-safe staged name that passes the path check", () => {
    for (const name of ["Statement (Nov) 2026.pdf", "relevé de compte.csv", "../../etc/passwd", ".env", "a".repeat(300) + ".pdf", "   ", "对账单.pdf"]) {
      const staged = stagedFileName(name);
      expect(staged).toMatch(/^[A-Za-z0-9._-]{1,100}$/);
      expect(isOwnStagedPath(`incoming/${me}/${id}/${staged}`, me)).toBe(true);
    }
    expect(stagedFileName("Statement (Nov) 2026.pdf")).toBe("Statement_Nov_2026.pdf");
    expect(stagedFileName("a".repeat(300) + ".pdf").endsWith(".pdf")).toBe(true);
  });

  it("allows 20 MB direct to storage and the smaller limit through the app", () => {
    expect(uploadLimit(true)).toEqual({ bytes: DIRECT_UPLOAD_BYTES, label: "20 MB" });
    expect(uploadLimit(false).bytes).toBe(MAX_UPLOAD_BYTES);
    expect(DIRECT_UPLOAD_BYTES).toBeGreaterThan(MAX_UPLOAD_BYTES);
  });
});
