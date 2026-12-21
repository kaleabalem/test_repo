import { describe, expect, it } from "vitest";

import { TABLE_ORDER } from "@/lib/db/types";
import { hasEmDash } from "@/lib/format";

import { buildDemoDataset } from "./demo";

const data = buildDemoDataset("2026-12-21");
const P = "2026-11";

describe("demo seed", () => {
  it("is deterministic", () => {
    const again = buildDemoDataset("2026-12-21");
    expect(again.hold_items.map((h) => h.id)).toEqual(data.hold_items.map((h) => h.id));
    expect(again.account_periods.map((a) => a.unexplained_cents)).toEqual(data.account_periods.map((a) => a.unexplained_cents));
  });

  it("shows every close status in the close month", () => {
    const statuses = new Set(data.account_periods.filter((a) => a.period === P).map((a) => a.status));
    for (const s of ["not_started", "statements_uploaded", "tied_out", "approved_for_qbo", "reconciled", "package_sent"]) {
      expect(statuses.has(s as never)).toBe(true);
    }
  });

  it("never commingles entities", () => {
    const entityOfAccount = new Map(data.accounts.map((a) => [a.id, a.entity_id]));
    for (const t of ["statement_lines", "qbo_transactions", "hold_items", "account_periods", "reconciliation_matches", "qbo_action_batches"] as const) {
      for (const row of data[t]) expect(entityOfAccount.get(row.account_id)).toBe(row.entity_id);
    }
    for (const p of data.intercompany_pairs) expect(p.from_entity_id).not.toBe(p.to_entity_id);
  });

  it("only verifies reconciliations that are fully explained", () => {
    for (const ap of data.account_periods) {
      if (ap.recon_status === "verified") expect(ap.unexplained_cents ?? 0).toBe(0);
    }
    const touring = data.account_periods.find((a) => a.period === P && a.unexplained_cents === 25_000);
    expect(touring?.recon_status).not.toBe("verified");
  });

  it("holds obey the classification guardrails", () => {
    for (const h of data.hold_items) {
      if (h.evidence_type === "payee_only") expect(h.confidence).not.toBe("high");
      if (h.evidence_type === "none") expect(h.confidence).toBe("low");
      if (["approved", "batched", "posted"].includes(h.status)) {
        expect(h.decided_category).toBeTruthy();
        expect(h.decided_by).toBeTruthy();
      }
    }
  });

  it("internal questions are never sent", () => {
    for (const q of data.open_questions.filter((x) => x.audience === "internal")) {
      expect(q.first_sent_at).toBeNull();
      expect(q.times_sent).toBe(0);
    }
  });

  it("settlement variances are stated, not forced", () => {
    const variance = data.show_settlements.filter((s) => s.status === "variance");
    expect(variance.length).toBeGreaterThan(0);
    for (const s of data.show_settlements) {
      if (s.matched_deposit_cents !== null) expect(s.variance_cents).toBe(s.matched_deposit_cents - s.net_per_settlement_cents);
      if (s.status === "matched") expect(s.variance_cents).toBe(0);
    }
  });

  it("loan payments always split to the payment amount", () => {
    for (const p of data.loan_payments) expect(p.principal_cents + p.interest_cents).toBe(p.payment_cents);
    expect(data.loan_payments.at(-1)!.balance_after_cents).toBe(0);
    expect(data.loan_payments.some((p) => p.status === "split_mismatch")).toBe(true);
  });

  it("uses no em dashes and no unmasked identifiers in generated text", () => {
    const text = JSON.stringify({
      q: data.open_questions,
      h: data.hold_items.map((h) => [h.hold_reason, h.draft_question, h.suggested_memo, h.decided_memo]),
      a: data.hygiene_alerts,
      p: data.financial_packages,
      e: data.email_logs,
    });
    expect(hasEmDash(text)).toBe(false);
    for (const a of data.accounts) expect(a.account_mask).toMatch(/^[0-9]{4}$/);
    for (const e of data.entities) if (e.ein_last4) expect(e.ein_last4).toMatch(/^[0-9]{4}$/);
  });

  it("balance sheets balance and every table is populated", () => {
    for (const e of data.entities) {
      const rows = data.report_lines.filter((r) => r.entity_id === e.id && r.report === "balance_sheet" && r.period === P);
      if (rows.length === 0) continue;
      const sum = (s: string) => rows.filter((r) => r.section === s).reduce((x, r) => x + r.amount_cents, 0);
      expect(sum("Assets")).toBe(sum("Liabilities") + sum("Equity"));
    }
    for (const t of TABLE_ORDER) expect(data[t].length, t).toBeGreaterThan(0);
  });
});
