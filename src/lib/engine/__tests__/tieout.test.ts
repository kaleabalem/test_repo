import { describe, expect, it } from "vitest";

import { buildWaterfall, diffRegister, fingerprintRegister, runTieout } from "../tieout";
import { account, coa, line, txn } from "./fixtures";

const ap = (over: Record<string, unknown> = {}) => ({
  id: "ap1",
  period: "2026-11",
  opening_balance_cents: 100_000,
  ending_balance_cents: 100_000,
  qbo_balance_cents: 100_000,
  feed_cutoff_date: "2026-11-20",
  statement_end_date: "2026-11-30",
  ...over,
});

describe("runTieout", () => {
  it("ties to $0.00 when every line pairs up, including small date differences", () => {
    const lines = [line("2026-11-03", -120, "DELTA AIR LINES ATLANTA GA"), line("2026-11-10", 500, "ACH CREDIT PROMOTER")];
    const txns = [txn("2026-11-01", -120, "TOUR | TRAVEL | Delta | LAX-BNA || DELTA AIR LINES ATLANTA GA"), txn("2026-11-10", 500, "deposit")];
    const r = runTieout({
      account,
      accountPeriod: ap({ ending_balance_cents: 100_000 + 38_000, qbo_balance_cents: 100_000 + 38_000 }),
      statementLines: lines,
      qboTxns: txns,
      coa,
      dateWindowDays: 3,
    });
    expect(r.counts.matched).toBe(2);
    expect(r.matches.find((m) => m.match_type === "date_window")?.days_apart).toBe(-2);
    expect(r.waterfall.unexplained_cents).toBe(0);
    expect(r.waterfall.tied).toBe(true);
  });

  it("splits missing lines by the feed cutoff and never nets them", () => {
    const lines = [line("2026-11-12", -218.4, "COMCAST BUSINESS"), line("2026-11-25", -54.99, "ADOBE CREATIVE CLOUD")];
    const end = 100_000 - 21_840 - 5_499;
    const r = runTieout({
      account,
      accountPeriod: ap({ ending_balance_cents: end, qbo_balance_cents: 100_000 }),
      statementLines: lines,
      qboTxns: [],
      coa,
      dateWindowDays: 3,
    });
    expect(r.counts.missing_before_cutoff).toBe(1);
    expect(r.counts.missing_after_cutoff).toBe(1);
    const before = r.waterfall.sections.find((s) => s.key === "missing_before_cutoff")!;
    expect(before.items).toHaveLength(1);
    expect(before.total_cents).toBe(-21_840);
    expect(r.waterfall.explained_cents).toBe(-27_339);
    expect(r.waterfall.unexplained_cents).toBe(0);
  });

  it("reports an unexplained difference to the cent instead of plugging it", () => {
    const lines = [line("2026-11-05", -100, "SHELL OIL")];
    const txns = [txn("2026-11-05", -100, "fuel")];
    const r = runTieout({
      account,
      accountPeriod: ap({ ending_balance_cents: 90_000, qbo_balance_cents: 90_000 - 25_000 }),
      statementLines: lines,
      qboTxns: txns,
      coa,
      dateWindowDays: 3,
    });
    expect(r.waterfall.unexplained_cents).toBe(25_000);
    expect(r.waterfall.tied).toBe(false);
    expect(r.matches.every((m) => m.match_type !== "manual")).toBe(true);
  });

  it("lists QBO-only lines and flags a duplicate entry", () => {
    const lines = [line("2026-11-19", -1100, "ACH DEBIT HARBORLINE BUSINESS MGMT FEE")];
    const memo = "GENERAL | MANAGEMENT | Harborline || ACH DEBIT HARBORLINE BUSINESS MGMT FEE";
    const txns = [txn("2026-11-19", -1100, memo), txn("2026-11-19", -1100, memo)];
    const r = runTieout({
      account,
      accountPeriod: ap({ ending_balance_cents: -10_000, qbo_balance_cents: -120_000, opening_balance_cents: 100_000 }),
      statementLines: lines,
      qboTxns: txns,
      coa,
      dateWindowDays: 3,
    });
    expect(r.counts.qbo_only).toBe(1);
    expect(r.alerts.some((a) => a.kind === "duplicate_charge" && a.qbo_transaction_ids?.length === 2)).toBe(true);
  });

  it("pairs a clear payee match with a different amount and cites the variance", () => {
    const lines = [line("2026-11-07", -1875, "NORTHLIGHT TALENT COMMISSION ACH")];
    const txns = [txn("2026-11-07", -1785, "GENERAL | COMMISSION | Northlight Talent || NORTHLIGHT TALENT COMMISSION ACH")];
    const r = runTieout({ account, accountPeriod: ap(), statementLines: lines, qboTxns: txns, coa, dateWindowDays: 3 });
    const m = r.matches.find((x) => x.discrepancy === "amount_mismatch")!;
    expect(m.variance_cents).toBe(-9_000);
    expect(r.waterfall.sections.find((s) => s.key === "amount_mismatch")!.total_cents).toBe(-9_000);
  });

  it("raises hygiene alerts: voided but cleared, card payment as expense, self-coded, feed error", () => {
    const lines = [
      line("2026-11-13", -1420, "CHECK 1045", { check_number: "1045" }),
      line("2026-11-09", -4300, "MERIDIAN CARD AUTOPAY ...2055"),
      line("2026-11-10", -500, "ONLINE TRANSFER TO SAV ...9902"),
    ];
    const txns = [
      txn("2026-11-07", -1420, "session", { is_voided: true, doc_num: "1045", payee: "Halden Strings" }),
      txn("2026-11-09", -4300, "x || MERIDIAN CARD AUTOPAY ...2055", { category: "Advertising & Promotion" }),
      txn("2026-11-10", -500, "x || ONLINE TRANSFER TO SAV ...9902", { category: "Operating Checking (4471)" }),
    ];
    const r = runTieout({
      account: { ...account, feed_status: "error", feed_error_code: "377" },
      accountPeriod: ap(),
      statementLines: lines,
      qboTxns: txns,
      coa,
      dateWindowDays: 3,
    });
    const kinds = r.alerts.map((a) => a.kind);
    expect(kinds).toContain("voided_but_cleared");
    expect(kinds).toContain("card_payment_as_expense");
    expect(kinds).toContain("self_coded_ach");
    expect(kinds).toContain("feed_error");
    expect(r.alerts.find((a) => a.kind === "feed_error")!.title).toContain("377");
    // The voided entry does not count toward the QBO side, so the check is still missing.
    expect(r.counts.missing_before_cutoff).toBe(1);
  });

  it("links a voided check exported at 0.00 to the bank line by its check number", () => {
    const lines = [
      line("2026-11-13", -1420, "CHECK 1045", { check_number: "1045" }),
      line("2026-11-14", -90, "CHECK 1046", { check_number: "1046" }),
    ];
    // A QBO export shows a voided transaction with no amount left.
    const txns = [txn("2026-11-07", 0, "Voided", { is_voided: true, doc_num: "1045", payee: "Halden Strings" })];
    const r = runTieout({ account, accountPeriod: ap(), statementLines: lines, qboTxns: txns, coa, dateWindowDays: 3 });
    const alerts = r.alerts.filter((a) => a.kind === "voided_but_cleared");
    expect(alerts).toHaveLength(1);
    expect(alerts[0].amount_cents).toBe(lines[0].amount_cents);
    expect(alerts[0].statement_line_ids).toEqual([lines[0].id]);
  });

  it("recomputes the waterfall from stored matches after a manual match", () => {
    const l = line("2026-11-12", -300, "UNKNOWN VENDOR");
    const t = txn("2026-11-28", -300, "late entry");
    const apRow = ap({ ending_balance_cents: 70_000, qbo_balance_cents: 70_000 });
    const before = buildWaterfall(apRow, [l], [t], [
      { statement_line_id: l.id, qbo_transaction_id: null, discrepancy: "missing_before_cutoff" },
      { statement_line_id: null, qbo_transaction_id: t.id, discrepancy: "qbo_only" },
    ]);
    expect(before.unexplained_cents).toBe(0);
    expect(before.sections.filter((s) => s.items.length > 0)).toHaveLength(2);
    const after = buildWaterfall(apRow, [l], [t], [{ statement_line_id: l.id, qbo_transaction_id: t.id, discrepancy: null }]);
    expect(after.unexplained_cents).toBe(0);
    expect(after.sections.every((s) => s.items.length === 0)).toBe(true);
  });
});

describe("closed-period drift", () => {
  it("fingerprints are stable and order independent, and change when a line changes", () => {
    const a = txn("2026-10-03", -100, "a");
    const b = txn("2026-10-09", -250, "b");
    expect(fingerprintRegister([a, b])).toBe(fingerprintRegister([b, a]));
    expect(fingerprintRegister([a, b])).not.toBe(fingerprintRegister([a, { ...b, amount_cents: -27_500 }]));
  });

  it("names exactly what changed", () => {
    const a = txn("2026-10-03", -100, "a");
    const b = txn("2026-10-09", -250, "b");
    const changes = diffRegister([a, b], [{ ...a, amount_cents: -12_500 }, { ...b, is_voided: true }, txn("2026-10-20", -40, "new")]);
    expect(changes.map((c) => c.kind).sort()).toEqual(["added", "changed", "changed"]);
    expect(changes.find((c) => c.row_ref === a.row_ref)!.amount_cents).toBe(-2_500);
  });
});
