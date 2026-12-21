import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { Period } from "@/lib/db/types";
import { buildDemoDataset } from "@/lib/seed/demo";

import { detectDocType } from "../detect";
import { parseQboAccountList, parseQboRegister, parseQboReport, registerBalanceAsOf } from "../qbo-csv";
import { buildSampleSet } from "../samples";
import { parseStatementCsv } from "../statement-csv";

/**
 * The committed files in samples/ must round trip through the parsers to the
 * same line counts, amounts and balances as the dataset they were written from.
 */
const dir = path.join(process.cwd(), "samples");
const manifest = JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8")) as {
  seed_date: string;
  entity: string;
  period: Period;
  files: { file_name: string; doc_type: string }[];
};
const read = (docType: string) => {
  const entry = manifest.files.find((f) => f.doc_type === docType);
  if (!entry) throw new Error(`No ${docType} file in samples/manifest.json`);
  return { name: entry.file_name, text: readFileSync(path.join(dir, entry.file_name), "utf8") };
};

const ds = buildDemoDataset(manifest.seed_date);
const period = manifest.period;
const entity = ds.entities.find((e) => e.name === manifest.entity)!;
const account = ds.accounts.find((a) => a.entity_id === entity.id && a.name === "Operating Checking")!;
const ap = ds.account_periods.find((p) => p.account_id === account.id && p.period === period)!;
const effective = (t: { amount_cents: number; is_voided: boolean }) => (t.is_voided ? 0 : t.amount_cents);

describe("samples round trip", () => {
  it("is for the close month of the seed, on the account the brief names", () => {
    expect(entity.name).toBe("Vance Music LLC");
    expect(account.account_mask).toBe("4471");
    expect(ap.statement_document_id).not.toBeNull();
    expect(manifest.files).toHaveLength(5);
  });

  it("committed files are exactly what the generator writes", () => {
    const set = buildSampleSet(ds, { entityName: entity.name, accountName: account.name, period, today: manifest.seed_date });
    for (const file of set.files) {
      expect(readFileSync(path.join(dir, file.file_name), "utf8"), file.file_name).toBe(file.content);
    }
    expect(set.files.map((f) => f.file_name).sort()).toEqual(manifest.files.map((f) => f.file_name).sort());
  });

  it("bank statement: same lines, amounts, running balances and balances, and it foots", () => {
    const { name, text } = read("bank_statement");
    expect(detectDocType(name, text.slice(0, 4000))).toMatchObject({ doc_type: "bank_statement", mask_hints: ["4471"] });
    const seeded = ds.statement_lines.filter((l) => l.account_id === account.id && l.period === period).sort((a, b) => a.line_no - b.line_no);
    const parsed = parseStatementCsv(text, { accountType: account.account_type });

    expect(seeded.length).toBeGreaterThan(20);
    expect(parsed.lines).toHaveLength(seeded.length);
    expect(parsed.lines.map((l) => [l.line_no, l.posted_date, l.amount_cents, l.description, l.running_balance_cents, l.check_number])).toEqual(
      seeded.map((l) => [l.line_no, l.posted_date, l.amount_cents, l.description, l.running_balance_cents, l.check_number]),
    );
    expect(parsed.opening_balance_cents).toBe(ap.opening_balance_cents);
    expect(parsed.ending_balance_cents).toBe(ap.ending_balance_cents);
    expect(parsed.stated_start_date).toBe(ap.statement_start_date);
    expect(parsed.stated_end_date).toBe(ap.statement_end_date);
    expect(parsed.foot).toMatchObject({ checked: true, balances_foot: true, foot_variance_cents: 0, line_count: seeded.length });
    expect(parsed.issues.filter((i) => i.severity === "review")).toEqual([]);
  });

  it("QBO transaction detail: same rows, effective amounts, cleared flags, voids and register balance", () => {
    const { name, text } = read("qbo_transaction_detail");
    expect(detectDocType(name, text.slice(0, 4000)).doc_type).toBe("qbo_transaction_detail");
    const seeded = ds.qbo_transactions
      .filter((t) => t.account_id === account.id && t.period === period)
      .sort((a, b) => a.txn_date.localeCompare(b.txn_date) || a.row_ref.localeCompare(b.row_ref, "en", { numeric: true }));
    const reg = parseQboRegister(text, {
      kind: "detail",
      accountType: account.account_type,
      accountNames: [account.qbo_account_name ?? account.name, account.name],
      accountMask: account.account_mask,
      strictName: true,
    });

    expect(seeded.length).toBeGreaterThan(10);
    expect(reg.group_name).toBe(account.qbo_account_name);
    expect(reg.rows).toHaveLength(seeded.length);
    expect(reg.rows.map((r) => [r.txn_date, r.amount_cents, r.txn_type, r.doc_num, r.payee, r.category, r.cleared_status, r.is_voided])).toEqual(
      seeded.map((t) => [t.txn_date, effective(t), t.txn_type, t.doc_num, t.payee, t.category, t.cleared_status, t.is_voided]),
    );
    // Memos survive except on voided rows, where QBO replaces the memo with "Voided".
    expect(reg.rows.map((r) => r.memo)).toEqual(seeded.map((t) => (t.is_voided ? "Voided" : t.memo)));
    expect(seeded.some((t) => t.is_voided)).toBe(true);
    expect(seeded.some((t) => t.cleared_status === "uncleared")).toBe(true);
    expect(new Set(reg.rows.map((r) => r.row_ref)).size).toBe(reg.rows.length);

    expect(registerBalanceAsOf(reg, ap.statement_end_date!)).toBe(ap.qbo_balance_cents);
    expect(reg.ending_balance_cents).toBe(ap.qbo_balance_cents);
    expect(reg.rows.reduce((s, r) => s + r.amount_cents, 0)).toBe(seeded.reduce((s, t) => s + effective(t), 0));
    expect(reg.issues.filter((i) => i.severity === "review")).toEqual([]);
  });

  it("profit and loss: same sections, accounts, month and year to date amounts", () => {
    const { name, text } = read("qbo_pnl");
    expect(detectDocType(name, text.slice(0, 4000)).doc_type).toBe("qbo_pnl");
    const seeded = ds.report_lines.filter((l) => l.entity_id === entity.id && l.period === period && l.report === "pnl").sort((a, b) => a.sort_order - b.sort_order);
    const report = parseQboReport(text, { report: "pnl", period });
    expect(seeded.length).toBeGreaterThan(10);
    expect(report.title_period).toBe(period);
    expect(report.lines.map((l) => [l.section, l.account_name, l.amount_cents, l.ytd_cents, l.sort_order])).toEqual(
      seeded.map((l) => [l.section, l.account_name, l.amount_cents, l.ytd_cents, l.sort_order]),
    );
    expect(report.issues).toEqual([]);
  });

  it("balance sheet: same sections, accounts and amounts, and it balances", () => {
    const { name, text } = read("qbo_balance_sheet");
    expect(detectDocType(name, text.slice(0, 4000)).doc_type).toBe("qbo_balance_sheet");
    const seeded = ds.report_lines
      .filter((l) => l.entity_id === entity.id && l.period === period && l.report === "balance_sheet")
      .sort((a, b) => a.sort_order - b.sort_order);
    const report = parseQboReport(text, { report: "balance_sheet", period });
    expect(seeded.length).toBeGreaterThan(5);
    expect(report.title_period).toBe(period);
    expect(report.lines.map((l) => [l.section, l.account_name, l.amount_cents, l.ytd_cents])).toEqual(
      seeded.map((l) => [l.section, l.account_name, l.amount_cents, l.ytd_cents]),
    );
    expect(report.section_totals.Assets).toBe(report.section_totals.Liabilities + report.section_totals.Equity);
    expect(report.issues).toEqual([]);
  });

  it("account list: same accounts, types, numbers and balance sheet flags", () => {
    const { name, text } = read("qbo_account_list");
    expect(detectDocType(name, text.slice(0, 4000)).doc_type).toBe("qbo_account_list");
    const seeded = ds.coa_accounts.filter((c) => c.entity_id === entity.id);
    const list = parseQboAccountList(text);
    expect(seeded.length).toBeGreaterThan(20);
    expect(list.accounts.map((a) => [a.name, a.account_type, a.detail_type, a.number, a.is_balance_sheet])).toEqual(
      seeded.map((c) => [c.name, c.account_type, c.detail_type, c.number, c.is_balance_sheet]),
    );
    expect(list.issues).toEqual([]);
  });
});
