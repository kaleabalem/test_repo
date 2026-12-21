import { beforeEach, describe, expect, it } from "vitest";

import type { SessionUser } from "@/lib/auth";
import { MemoryStore } from "@/lib/db/memory-store";
import type { ProposedAdjustment } from "@/lib/db/types";
import { hasEmDash } from "@/lib/format";
import { buildDemoDataset } from "@/lib/seed/demo";
import {
  createManualAdjustment,
  decideAdjustment,
  markAdjustmentPosted,
  qboCorrectionText,
} from "@/lib/services/adjustments";

const user: SessionUser = { id: "u1", email: "cpa@example.com", name: "Test CPA", role: "principal" };

let store: MemoryStore;
let byRef: Map<string, ProposedAdjustment>;

beforeEach(async () => {
  store = new MemoryStore(buildDemoDataset("2026-12-21"));
  const all = await store.list("proposed_adjustments");
  byRef = new Map(all.map((a) => [a.qbo_row_ref ?? "", a]));
});

const logsFor = (id: string) => store.list("audit_logs", { where: { subject_id: id } });

describe("decideAdjustment", () => {
  it("approves a proposal, records who and when, and writes the audit entry", async () => {
    const adj = byRef.get("TD-2075")!;
    expect(adj.status).toBe("proposed");

    const updated = await decideAdjustment(store, user, adj.id, "approved");
    expect(updated.status).toBe("approved");
    expect(updated.decided_by).toBe("Test CPA");
    expect(updated.decided_at).toBeTruthy();
    // An approval is only a decision: the amount, date and accounts are untouched.
    expect(updated.amount_cents).toBe(adj.amount_cents);
    expect(updated.txn_date).toBe(adj.txn_date);
    expect(updated.from_account).toBe(adj.from_account);
    expect(updated.to_account).toBe(adj.to_account);

    const logs = await logsFor(adj.id);
    expect(logs.map((l) => l.action)).toEqual(["adjustment.approve"]);
    expect(logs[0].actor).toBe("Test CPA");
    expect(logs[0].entity_id).toBe(adj.entity_id);
    expect(logs[0].summary).toContain("TD-2075");
    expect(logs[0].summary).toContain("$75,000.00");
    expect(hasEmDash(logs[0].summary)).toBe(false);
  });

  it("rejects a proposal with the same decision fields", async () => {
    const adj = byRef.get("TD-2047")!;
    const updated = await decideAdjustment(store, user, adj.id, "rejected");
    expect(updated.status).toBe("rejected");
    expect(updated.decided_by).toBe("Test CPA");
    expect(updated.decided_at).toBeTruthy();
    expect((await logsFor(adj.id)).map((l) => l.action)).toEqual(["adjustment.reject"]);
  });

  it("does not approve twice, and never reopens a posted or rejected adjustment", async () => {
    const adj = byRef.get("TD-2080")!;
    await decideAdjustment(store, user, adj.id, "approved");
    await expect(decideAdjustment(store, user, adj.id, "approved")).rejects.toThrow(/already approved/);

    const posted = byRef.get("TD-1988")!;
    expect(posted.status).toBe("posted");
    await expect(decideAdjustment(store, user, posted.id, "approved")).rejects.toThrow(/posted/);
    await expect(decideAdjustment(store, user, posted.id, "rejected")).rejects.toThrow(/posted/);

    const other = byRef.get("TD-2047")!;
    await decideAdjustment(store, user, other.id, "rejected");
    await expect(decideAdjustment(store, user, other.id, "approved")).rejects.toThrow(/already rejected/);
  });
});

describe("markAdjustmentPosted", () => {
  it("only moves an approved adjustment to posted, and keeps the approver", async () => {
    const adj = byRef.get("TD-2075")!;
    await expect(markAdjustmentPosted(store, user, adj.id)).rejects.toThrow(/Approve this adjustment/);

    const approver: SessionUser = { ...user, id: "u2", name: "First CPA" };
    const approved = await decideAdjustment(store, approver, adj.id, "approved");
    const posted = await markAdjustmentPosted(store, user, adj.id);
    expect(posted.status).toBe("posted");
    expect(posted.decided_by).toBe("First CPA");
    expect(posted.decided_at).toBe(approved.decided_at);

    const logs = await logsFor(adj.id);
    expect(logs.map((l) => l.action).sort()).toEqual(["adjustment.approve", "adjustment.posted"]);
    const postedLog = logs.find((l) => l.action === "adjustment.posted")!;
    expect(postedLog.actor).toBe("Test CPA");
    expect(postedLog.summary).toContain("by hand");

    await expect(markAdjustmentPosted(store, user, adj.id)).rejects.toThrow(/already marked as posted/);
  });
});

describe("createManualAdjustment", () => {
  const base = async () => {
    const entity = (await store.list("entities")).find((e) => e.name === "Vance Music LLC")!;
    return {
      entityId: entity.id,
      period: "2026-11",
      qboRowRef: "TD-2101",
      txnDate: "2026-11-18",
      description: "Recode studio rental",
      fromAccount: "Rent",
      toAccount: "Studio Rental",
      amount: "1,250.00",
      reason: "Invoice 4471 from the studio, in the vault",
    };
  };

  it("creates a proposed, manual adjustment with a positive amount and an audit entry", async () => {
    const input = await base();
    const created = await createManualAdjustment(store, user, input);
    expect(created.status).toBe("proposed");
    expect(created.source).toBe("manual");
    expect(created.amount_cents).toBe(125000);
    expect(created.decided_by ?? null).toBeNull();
    expect(created.entity_id).toBe(input.entityId);
    expect(created.qbo_row_ref).toBe("TD-2101");

    const logs = await logsFor(created.id);
    expect(logs.map((l) => l.action)).toEqual(["adjustment.create"]);
    expect(logs[0].summary).toContain("$1,250.00");
  });

  it("strips em dashes and masks long account numbers in free text", async () => {
    const input = await base();
    const created = await createManualAdjustment(store, user, {
      ...input,
      description: "Recode studio rental \u2014 November",
      reason: "Paid from account 123456789012 per the lease",
    });
    expect(hasEmDash(created.description)).toBe(false);
    expect(created.reason).not.toContain("123456789012");
  });

  it("refuses bad input and excluded entities without writing anything", async () => {
    const input = await base();
    const before = (await store.list("proposed_adjustments")).length;
    const excluded = (await store.list("entities")).find((e) => e.is_excluded)!;

    await expect(createManualAdjustment(store, user, { ...input, entityId: "" })).rejects.toThrow(/Choose the entity/);
    await expect(createManualAdjustment(store, user, { ...input, entityId: excluded.id })).rejects.toThrow(/excluded/);
    await expect(createManualAdjustment(store, user, { ...input, period: "2026-13" })).rejects.toThrow(/valid month/);
    await expect(createManualAdjustment(store, user, { ...input, toAccount: " rent " })).rejects.toThrow(/same/);
    await expect(createManualAdjustment(store, user, { ...input, amount: "0" })).rejects.toThrow(/positive/);
    await expect(createManualAdjustment(store, user, { ...input, amount: "-50" })).rejects.toThrow(/positive/);
    await expect(createManualAdjustment(store, user, { ...input, reason: "  " })).rejects.toThrow(/reason/);
    await expect(createManualAdjustment(store, user, { ...input, txnDate: "11/18/2026" })).rejects.toThrow(/date/);

    expect((await store.list("proposed_adjustments")).length).toBe(before);
  });
});

describe("qboCorrectionText", () => {
  const entity = { name: "Vance Touring LLC", qbo_company_name: "Vance Touring LLC" };
  const adj = {
    qbo_row_ref: "TD-2075",
    txn_date: "2026-11-20",
    from_account: "Touring Income",
    to_account: "Label Advances (Recoupable)",
    amount_cents: 7500000,
    description: "Reclass tour support",
  };

  it("writes a recode instruction that names the row, date, accounts and amount", () => {
    expect(qboCorrectionText(adj, entity, 7500000)).toBe(
      "In Vance Touring LLC, open row TD-2075 dated 11/20/2026 and change the category from Touring Income to Label Advances (Recoupable). Amount $75,000.00. Do not change the amount or date.",
    );
  });

  it("writes a split when the QBO row is larger than the adjustment, to the cent", () => {
    const text = qboCorrectionText(
      { ...adj, qbo_row_ref: "TD-2080", from_account: "Equipment Loan Payable", to_account: "Interest Expense", amount_cents: 37977 },
      entity,
      -188961,
    );
    expect(text).toContain("open row TD-2080 dated 11/20/2026 ($1,889.61 total) and split it");
    expect(text).toContain("move $379.77 from Equipment Loan Payable to Interest Expense");
    expect(text).toContain("leave $1,509.84 in Equipment Loan Payable");
    expect(text).toContain("Do not change the total amount or the date.");
  });

  it("falls back to the description when there is no row reference or company name", () => {
    const text = qboCorrectionText({ ...adj, qbo_row_ref: null, txn_date: null }, { name: "Vance Touring LLC", qbo_company_name: null });
    expect(text).toContain("In the QBO company for Vance Touring LLC, find the transaction for \"Reclass tour support\"");
    expect(text).toContain("move $75,000.00 from Touring Income to Label Advances (Recoupable)");
    expect(hasEmDash(text)).toBe(false);
  });
});
