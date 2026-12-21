import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionUser } from "@/lib/auth";
import { MemoryStore } from "@/lib/db/memory-store";
import type { Entity } from "@/lib/db/types";
import { dueSchedule, levelPayment } from "@/lib/engine/music";
import { hasEmDash } from "@/lib/format";
import { buildDemoDataset } from "@/lib/seed/demo";
import {
  addManualPair,
  createLoan,
  createWithholding,
  decideIntercompanyPair,
  loadDepositOptions,
  matchSettlementDeposit,
  proposeAdvanceReclass,
  proposeLoanCorrection,
  resolveSettlementVariance,
  saveSettlement,
  scanIntercompany,
  setCertificateStatus,
  unmatchSettlement,
  validateLoanPayment,
  type SettlementInput,
} from "@/lib/services/touring";

const user: SessionUser = { id: "u1", email: "cpa@example.com", name: "Test CPA", role: "principal" };
const TODAY = "2026-12-21";

let store: MemoryStore;
let entities: Map<string, Entity>;

beforeEach(async () => {
  // The services read today's date from the clock: pin it to the day the seed is built for.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${TODAY}T17:00:00.000Z`));
  store = new MemoryStore(buildDemoDataset(TODAY));
  entities = new Map((await store.list("entities")).map((e) => [e.short_name, e]));
});

afterEach(() => {
  vi.useRealTimers();
});

const actions = async (subjectId: string) => (await store.list("audit_logs", { where: { subject_id: subjectId } })).map((l) => l.action);
const settlementAt = async (venue: string) => (await store.list("show_settlements")).find((s) => s.venue.includes(venue))!;

describe("show settlements", () => {
  it("resolving a variance needs a note and keeps the variance amount", async () => {
    const northstar = await settlementAt("Northstar");
    expect(northstar.status).toBe("variance");
    expect(northstar.variance_cents).toBe(-50000);

    await expect(resolveSettlementVariance(store, user, northstar.id, " ")).rejects.toThrow();
    const resolved = await resolveSettlementVariance(store, user, northstar.id, "Promoter withheld a $500.00 stagehand overtime charge.");
    expect(resolved.status).toBe("resolved");
    // The variance is explained, never forced to zero.
    expect(resolved.variance_cents).toBe(-50000);
    expect(resolved.matched_deposit_cents).toBe(2731000);
    expect(resolved.net_per_settlement_cents).toBe(2781000);
    expect(resolved.notes).toContain("stagehand overtime");
    expect(resolved.notes).toContain("Test CPA");
    expect(await actions(northstar.id)).toContain("settlement.resolve");
  });

  it("a settlement that already ties cannot be resolved with a note", async () => {
    const lantern = await settlementAt("Lantern");
    expect(lantern.status).toBe("matched");
    await expect(resolveSettlementVariance(store, user, lantern.id, "Nothing to explain here.")).rejects.toThrow();
  });

  it("matching a deposit stores the variance to the cent and only calls it matched at zero", async () => {
    const ryman = await settlementAt("Ryman");
    expect(ryman.status).toBe("awaiting_settlement");
    const input = (gross: number): SettlementInput => ({
      entity_id: ryman.entity_id,
      show_date: ryman.show_date,
      venue: ryman.venue,
      city: ryman.city,
      region: ryman.region,
      promoter: ryman.promoter,
      currency: ryman.currency,
      gross_guarantee_cents: gross,
      overage_cents: 0,
      deductions: [{ kind: "agency_commission", label: "Agency commission (10%)", amount_cents: 350000 }],
      expected_account_id: null,
      document_id: null,
      notes: ryman.notes,
    });

    // Net 31,500.00 against the 31,000.00 wire on the statement: 500.00 short.
    const entered = await saveSettlement(store, user, input(3500000), ryman.id);
    expect(entered.net_per_settlement_cents).toBe(3150000);
    expect(entered.status).toBe("awaiting_deposit");
    const options = (await loadDepositOptions(store, [entered]))[entered.id];
    const wire = options.find((o) => o.amount_cents === 3100000)!;
    expect(wire).toBeTruthy();
    expect(wire.variance_cents).toBe(-50000);
    expect(wire.exact).toBe(false);

    const short = await matchSettlementDeposit(store, user, entered.id, wire.line_id);
    expect(short.status).toBe("variance");
    expect(short.variance_cents).toBe(-50000);
    expect(short.matched_deposit_cents).toBe(3100000);
    expect(short.matched_statement_line_id).toBe(wire.line_id);

    // The same line cannot be matched to a second settlement.
    const tabernacle = await settlementAt("Tabernacle");
    await expect(matchSettlementDeposit(store, user, tabernacle.id, wire.line_id)).rejects.toThrow();

    // Correcting the settlement restates the variance. Only a real zero is "matched".
    const corrected = await saveSettlement(store, user, input(3450000), ryman.id);
    expect(corrected.net_per_settlement_cents).toBe(3100000);
    expect(corrected.variance_cents).toBe(0);
    expect(corrected.status).toBe("matched");

    const unmatched = await unmatchSettlement(store, user, ryman.id);
    expect(unmatched.status).toBe("awaiting_deposit");
    expect(unmatched.matched_deposit_cents).toBeNull();
    expect(unmatched.variance_cents).toBeNull();
    expect(await actions(ryman.id)).toEqual(expect.arrayContaining(["settlement.update", "settlement.match", "settlement.unmatch"]));
  });

  it("never matches a deposit from another entity", async () => {
    const tabernacle = await settlementAt("Tabernacle");
    const foreign = (await store.list("statement_lines")).find((l) => l.entity_id !== tabernacle.entity_id && l.amount_cents > 0)!;
    await expect(matchSettlementDeposit(store, user, tabernacle.id, foreign.id)).rejects.toThrow();
  });
});

describe("withholding ledger", () => {
  it("moves a certificate forward with a date for each step and refuses dates out of order", async () => {
    const mn = (await store.list("withholding_items")).find((w) => w.jurisdiction === "Minnesota")!;
    expect(mn.certificate_status).toBe("not_requested");

    await expect(setCertificateStatus(store, user, mn.id, "requested", null)).rejects.toThrow();
    await expect(setCertificateStatus(store, user, mn.id, "requested", "2027-01-05")).rejects.toThrow(/future/);

    const requested = await setCertificateStatus(store, user, mn.id, "requested", "2026-12-15");
    expect(requested.certificate_status).toBe("requested");
    expect(requested.requested_on).toBe("2026-12-15");

    await expect(setCertificateStatus(store, user, mn.id, "received", "2026-12-01")).rejects.toThrow(/before/);
    const received = await setCertificateStatus(store, user, mn.id, "received", "2026-12-18");
    expect(received.received_on).toBe("2026-12-18");
    expect(received.requested_on).toBe("2026-12-15");

    // Moving back clears the later steps.
    const back = await setCertificateStatus(store, user, mn.id, "requested", "2026-12-16");
    expect(back.certificate_status).toBe("requested");
    expect(back.received_on).toBeNull();
    expect(back.applied_on).toBeNull();
    expect((await actions(mn.id)).filter((a) => a === "withholding.status")).toHaveLength(3);
  });

  it("links a new item to a settlement of the same entity only, once per jurisdiction", async () => {
    const oakland = await settlementAt("Fox Theater");
    const base = {
      entity_id: oakland.entity_id,
      settlement_id: oakland.id,
      form: "592-B",
      tax_year: 2026,
      show_date: oakland.show_date,
      payer: "Golden State Entertainment",
      gross_cents: 6500000,
      withheld_cents: 455000,
      notes: null,
    };
    await expect(createWithholding(store, user, { ...base, jurisdiction: "California" })).rejects.toThrow(/already in the ledger/);
    await expect(
      createWithholding(store, user, { ...base, jurisdiction: "Oakland city", entity_id: entities.get("MV Music")!.id }),
    ).rejects.toThrow(/different entity/);
    await expect(createWithholding(store, user, { ...base, jurisdiction: "Oakland city", withheld_cents: 7000000 })).rejects.toThrow();
    const created = await createWithholding(store, user, { ...base, jurisdiction: "Oakland city", withheld_cents: 10000 });
    expect(created.certificate_status).toBe("not_requested");
    expect(await actions(created.id)).toEqual(["withholding.create"]);
  });
});

describe("label advance guardrail", () => {
  it("proposes a reclass to a liability account once per QBO row and posts nothing", async () => {
    const txns = await store.list("qbo_transactions");
    const reyesRow = txns.find((x) => x.row_ref === "TD-2104")!;
    const before = await store.list("qbo_transactions", { where: { id: reyesRow.id } });

    await expect(proposeAdvanceReclass(store, user, reyesRow.id, "Royalty Income")).rejects.toThrow(/liability account/);
    const created = await proposeAdvanceReclass(store, user, reyesRow.id, "Label Advances (Recoupable)");
    expect(created).toMatchObject({
      source: "guardrail",
      status: "proposed",
      qbo_row_ref: "TD-2104",
      from_account: "Royalty Income",
      to_account: "Label Advances (Recoupable)",
      amount_cents: 1200000,
      entity_id: reyesRow.entity_id,
      decided_by: null,
    });
    expect(hasEmDash(`${created.description} ${created.reason}`)).toBe(false);
    expect(await actions(created.id)).toEqual(["advance.propose"]);
    // The QBO row itself is untouched: the app never posts.
    expect(await store.list("qbo_transactions", { where: { id: reyesRow.id } })).toEqual(before);

    await expect(proposeAdvanceReclass(store, user, reyesRow.id, "Label Advances (Recoupable)")).rejects.toThrow(/already exists/);
    // The seed already holds a proposal for the MV Touring row.
    const touringRow = txns.find((x) => x.row_ref === "TD-2075")!;
    await expect(proposeAdvanceReclass(store, user, touringRow.id, "Label Advances (Recoupable)")).rejects.toThrow(/already exists/);
    // A row that is not an advance booked to income is refused.
    const loanRow = txns.find((x) => x.row_ref === "TD-2080")!;
    await expect(proposeAdvanceReclass(store, user, loanRow.id, "Equipment Loan Payable")).rejects.toThrow(/not flagged/);
  });
});

describe("intercompany", () => {
  it("a repeated scan stores nothing twice, and only confirmed pairs reach the schedule", async () => {
    const mv = (await store.list("clients")).find((c) => c.code === "MV")!;
    const music = entities.get("MV Music")!.id;
    const touring = entities.get("MV Touring")!.id;
    const owed = async () => {
      const rows = dueSchedule(await store.list("intercompany_pairs", { where: { client_id: mv.id } }));
      return rows.find((r) => r.creditor_entity_id === music && r.debtor_entity_id === touring)?.balance_cents;
    };

    const scan = await scanIntercompany(store, user, mv.id, "2026-11");
    expect(scan.created).toHaveLength(0);
    expect(scan.scanned).toBeGreaterThan(0);
    expect(await owed()).toBe(1315940);

    const suggested = (await store.list("intercompany_pairs", { where: { client_id: mv.id, status: "suggested" } }))[0];
    expect(suggested.amount_cents).toBe(240000);
    await expect(decideIntercompanyPair(store, user, suggested.id, "rejected", "")).rejects.toThrow(/required/);
    const confirmed = await decideIntercompanyPair(store, user, suggested.id, "confirmed");
    expect(confirmed.status).toBe("confirmed");
    expect(await owed()).toBe(1555940);
    expect(await actions(suggested.id)).toEqual(["intercompany.confirm"]);

    const rejected = await decideIntercompanyPair(store, user, suggested.id, "rejected", "Reimbursement of a personal charge, not a transfer.");
    expect(rejected.status).toBe("rejected");
    expect(rejected.note).toContain("Reimbursement of a personal charge");
    expect(await owed()).toBe(1315940);
    // A rejected pair keeps its lines out of the next scan.
    expect((await scanIntercompany(store, user, mv.id, "2026-11")).created).toHaveLength(0);
  });

  it("a manual pair needs two entities of the same client and support for the amount", async () => {
    const mv = (await store.list("clients")).find((c) => c.code === "MV")!;
    const accounts = await store.list("accounts");
    const of = (short: string) => accounts.filter((a) => a.entity_id === entities.get(short)!.id && !a.is_excluded);
    const [musicA, musicB] = of("MV Music");
    const [touringA] = of("MV Touring");
    const [reyesA] = of("Reyes Sound");
    const base = {
      client_id: mv.id,
      txn_date: "2026-11-18",
      amount_cents: 125000,
      kind: "paid_on_behalf" as const,
      from_statement_line_id: null,
      to_statement_line_id: null,
      note: "MV Music paid the tour merch printer for MV Touring, invoice 4471.",
    };
    await expect(addManualPair(store, user, { ...base, from_account_id: musicA.id, to_account_id: musicB.id })).rejects.toThrow(/same entity/);
    await expect(addManualPair(store, user, { ...base, from_account_id: musicA.id, to_account_id: reyesA.id })).rejects.toThrow(/Both sides/);
    await expect(addManualPair(store, user, { ...base, from_account_id: musicA.id, to_account_id: touringA.id, note: null })).rejects.toThrow(/supports/);
    const created = await addManualPair(store, user, { ...base, from_account_id: musicA.id, to_account_id: touringA.id });
    expect(created).toMatchObject({ status: "confirmed", detected_by: "manual", period: "2026-11", amount_cents: 125000 });
    expect(await actions(created.id)).toEqual(["intercompany.add"]);
  });
});

describe("loans", () => {
  it("validates the month against QBO and proposes one correction per QBO row", async () => {
    const loan = (await store.list("loan_schedules"))[0];
    const { payment, check } = await validateLoanPayment(store, user, loan.id, "2026-11");
    expect(payment.seq).toBe(21);
    expect(check.status).toBe("split_mismatch");
    expect(payment).toMatchObject({ status: "split_mismatch", qbo_row_ref: "TD-2080", qbo_principal_cents: 188961, qbo_interest_cents: 0 });
    expect(payment.principal_cents + payment.interest_cents).toBe(payment.payment_cents);
    expect(await actions(payment.id)).toEqual(["loan.validate"]);

    // The seed already holds a live correction for this row: a second one is refused.
    await expect(proposeLoanCorrection(store, user, loan.id, "2026-11")).rejects.toThrow(/already exists/);

    // Once the CPA rejects that one, a new correction can be proposed.
    const seeded = (await store.list("proposed_adjustments", { where: { qbo_row_ref: "TD-2080" } }))[0];
    await store.update("proposed_adjustments", seeded.id, { status: "rejected", decided_by: user.name, decided_at: new Date().toISOString() });
    const created = await proposeLoanCorrection(store, user, loan.id, "2026-11");
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      source: "loan",
      status: "proposed",
      decided_by: null,
      entity_id: loan.entity_id,
      period: "2026-11",
      qbo_row_ref: "TD-2080",
      from_account: "Equipment Loan Payable",
      to_account: "Interest Expense",
      amount_cents: 37977,
    });
    expect(created[0].amount_cents).toBe(payment.interest_cents);
    expect(hasEmDash(`${created[0].description} ${created[0].reason}`)).toBe(false);
    expect(await actions(created[0].id)).toEqual(["loan.propose"]);
    await expect(proposeLoanCorrection(store, user, loan.id, "2026-11")).rejects.toThrow(/already exists/);

    // The QBO row is untouched, so the mismatch stays until QBO itself is corrected.
    const again = await validateLoanPayment(store, user, loan.id, "2026-11");
    expect(again.check.status).toBe("split_mismatch");
  });

  it("does not call a payment missing when no QBO export is on file for the month", async () => {
    const loan = (await store.list("loan_schedules"))[0];
    const december = (await store.list("loan_payments", { where: { loan_id: loan.id } })).find((p) => p.due_date === "2026-12-15")!;
    await expect(validateLoanPayment(store, user, loan.id, "2026-12")).rejects.toThrow(/No QBO export is on file/);
    expect((await store.get("loan_payments", december.id))!.status).toBe(december.status);
    // A month that is not due yet is left as scheduled.
    const january = await validateLoanPayment(store, user, loan.id, "2027-01");
    expect(january.check.status).toBe("scheduled");
  });

  it("stores a new loan with its level payment and a schedule that ends at zero", async () => {
    const studio = entities.get("Slow Tide")!;
    const { loan, payments } = await createLoan(store, user, {
      entity_id: studio.id,
      name: "Monitor system loan",
      lender: "Harbor Equipment Finance",
      original_principal_cents: 2400000,
      annual_rate_bps: 800,
      term_months: 24,
      first_payment_date: "2027-01-31",
      liability_account: "Monitor Loan Payable",
      interest_account: "Interest Expense",
      payment_account_id: null,
      match_pattern: "HARBOR MONITOR",
      notes: null,
    });
    expect(loan.payment_cents).toBe(levelPayment(2400000, 800, 24));
    expect(payments).toHaveLength(24);
    expect(payments[23].balance_after_cents).toBe(0);
    expect(payments.reduce((sum, p) => sum + p.principal_cents, 0)).toBe(2400000);
    expect(payments.every((p) => p.principal_cents + p.interest_cents === p.payment_cents && p.status === "scheduled")).toBe(true);
    // A month end date stays on the last day of shorter months.
    expect(payments[1].due_date).toBe("2027-02-28");
    expect(await actions(loan.id)).toEqual(["loan.create"]);

    await expect(
      createLoan(store, user, {
        entity_id: studio.id,
        name: "Bad loan",
        lender: "Nobody",
        original_principal_cents: 100000,
        annual_rate_bps: 500,
        term_months: 12,
        first_payment_date: "2027-01-15",
        liability_account: "Interest Expense",
        interest_account: "Interest Expense",
        payment_account_id: null,
        match_pattern: "X",
        notes: null,
      }),
    ).rejects.toThrow(/two different accounts/);
  });

  it("refuses to work an entity whose client has the modules off", async () => {
    const larkspur = (await store.list("clients")).find((c) => !c.music_modules_enabled)!;
    const entity = (await store.list("entities", { where: { client_id: larkspur.id } }))[0];
    await expect(
      createLoan(store, user, {
        entity_id: entity.id,
        name: "Van loan",
        lender: "Any Bank",
        original_principal_cents: 100000,
        annual_rate_bps: 500,
        term_months: 12,
        first_payment_date: "2027-01-15",
        liability_account: "Van Loan Payable",
        interest_account: "Interest Expense",
        payment_account_id: null,
        match_pattern: "ANY BANK",
        notes: null,
      }),
    ).rejects.toThrow(/turned off/);
  });
});
