import { describe, expect, it } from "vitest";

import type { EvidenceType, GuardrailFlag } from "@/lib/db/types";
import { UNCLASSIFIED } from "@/lib/engine/rules";

import {
  approvalBlockers,
  basisCitation,
  initialClassification,
  matchesStatusFilter,
  memoFor,
  needsBasis,
  parseBasisCitation,
  parseStatusFilter,
  SPLIT_CATEGORY,
  splitDifferenceLabel,
  splitStatus,
  storedSplits,
  type ApprovalForm,
  type ClassificationInput,
} from "./hold-logic";

const COA = ["Meals", "Lodging", "Ground Transportation", "Uncategorized Expense"];
const ctx = { coaNames: COA, structuredMemo: true };

const lodging: ClassificationInput = {
  category: "Lodging",
  event: "",
  bucket: "travel",
  payee: "Marriott",
  detail: "Nashville hotel",
};

function form(over: Partial<ApprovalForm> = {}): ApprovalForm {
  return { classification: lodging, splits: null, basis: { kind: "", note: "" }, flagsConfirmed: false, ...over };
}

function hold(over: Partial<{ amount_cents: number; evidence_type: EvidenceType; guardrail_flags: GuardrailFlag[] }> = {}) {
  return { amount_cents: -131590, evidence_type: "document" as EvidenceType, guardrail_flags: [] as GuardrailFlag[], ...over };
}

const fields = (h: ReturnType<typeof hold>, f: ApprovalForm) => approvalBlockers(h, f, ctx).map((b) => b.field);

describe("approval gate", () => {
  it("lets a supported line through", () => {
    expect(approvalBlockers(hold(), form(), ctx)).toEqual([]);
  });

  it("never approves Unclassified / Hold", () => {
    const blockers = approvalBlockers(hold(), form({ classification: { ...lodging, category: UNCLASSIFIED } }), ctx);
    expect(blockers.map((b) => b.field)).toEqual(["category"]);
    expect(blockers[0].message).toContain("can never be approved");
  });

  it("refuses a blank category, a catch-all account and an account outside the chart", () => {
    expect(fields(hold(), form({ classification: { ...lodging, category: "" } }))).toEqual(["category"]);
    expect(fields(hold(), form({ classification: { ...lodging, category: "Uncategorized Expense" } }))).toEqual(["category"]);
    expect(fields(hold(), form({ classification: { ...lodging, category: SPLIT_CATEGORY } }))).toEqual(["category"]);
    expect(fields(hold(), form({ classification: { ...lodging, category: "Rent" } }))).toEqual(["category"]);
  });

  it("needs the memo parts when the entity uses structured memos", () => {
    const bare = { ...lodging, bucket: " ", payee: "", detail: "" };
    expect(fields(hold(), form({ classification: bare }))).toEqual(["bucket", "payee", "detail"]);
    expect(approvalBlockers(hold(), form({ classification: bare }), { coaNames: COA, structuredMemo: false })).toEqual([]);
  });

  it("needs a basis and a note when the support is the payee name or nothing", () => {
    expect(needsBasis("payee_only")).toBe(true);
    expect(needsBasis("none")).toBe(true);
    expect(needsBasis("standing_rule")).toBe(false);
    expect(needsBasis("document")).toBe(false);
    expect(needsBasis("qbo_memo")).toBe(false);

    expect(fields(hold({ evidence_type: "payee_only" }), form())).toEqual(["basis", "basis_note"]);
    expect(fields(hold({ evidence_type: "none" }), form({ basis: { kind: "cpa_judgment", note: " " } }))).toEqual(["basis_note"]);
    expect(fields(hold({ evidence_type: "none" }), form({ basis: { kind: "document", note: "Invoice 2291 on file" } }))).toEqual([]);
  });

  it("needs the explicit confirmation when a guardrail flag is set", () => {
    const flagged = hold({ guardrail_flags: ["possible_intercompany"] });
    expect(fields(flagged, form())).toEqual(["flags"]);
    expect(fields(flagged, form({ flagsConfirmed: true }))).toEqual([]);
  });

  it("blocks a split that does not add up, to the cent", () => {
    const rows = [
      { category: "Lodging", amount_cents: 100000, memo: "" },
      { category: "Meals", amount_cents: 30000, memo: "" },
    ];
    const blockers = approvalBlockers(hold(), form({ splits: rows }), ctx);
    expect(blockers.map((b) => b.field)).toEqual(["split"]);
    expect(blockers[0].message).toContain("$15.90 still to assign");

    const tied = [rows[0], { ...rows[1], amount_cents: 31590 }];
    expect(approvalBlockers(hold(), form({ splits: tied }), ctx)).toEqual([]);

    const over = [rows[0], { ...rows[1], amount_cents: 31591 }];
    expect(approvalBlockers(hold(), form({ splits: over }), ctx)[0].message).toContain("$0.01 over the line amount");
  });

  it("checks every split row: two rows, real categories, real amounts", () => {
    expect(fields(hold(), form({ splits: [{ category: "Lodging", amount_cents: 131590, memo: "" }] }))).toEqual(["split"]);
    const rows = [
      { category: UNCLASSIFIED, amount_cents: 100000, memo: "" },
      { category: "Meals", amount_cents: null, memo: "" },
    ];
    const blockers = approvalBlockers(hold(), form({ splits: rows }), ctx);
    expect(blockers.map((b) => b.row)).toEqual([0, 1]);
    // The main category is not checked while the line is split.
    expect(fields(hold(), form({ classification: { ...lodging, category: UNCLASSIFIED }, splits: [rows[0], rows[1]] }))).toEqual(["split", "split"]);
  });
});

describe("splits", () => {
  it("measures against the absolute line amount", () => {
    const s = splitStatus(-131590, [{ amount_cents: 100000 }, { amount_cents: 31590 }]);
    expect(s).toEqual({ total_cents: 131590, target_cents: 131590, difference_cents: 0, complete: true });
    expect(splitDifferenceLabel(s)).toBe("Ties to the line amount");
  });

  it("is not complete with a blank row", () => {
    expect(splitStatus(5000, [{ amount_cents: 5000 }, { amount_cents: null }]).complete).toBe(false);
  });

  it("stores rows signed like the line, each with its own memo", () => {
    const line = { txn_date: "2026-11-27", amount_cents: -131590, bank_description: "MARRIOTT NASHVILLE TN" };
    const rows = [
      { category: "Lodging", amount_cents: 100000, memo: "" },
      { category: "Meals", amount_cents: 31590, memo: "Crew dinner" },
    ];
    const stored = storedSplits(line, lodging, rows);
    expect(stored.map((s) => s.amount_cents)).toEqual([-100000, -31590]);
    expect(stored.reduce((sum, s) => sum + s.amount_cents, 0)).toBe(line.amount_cents);
    expect(stored[0].memo).toBe("GENERAL | TRAVEL | Marriott | Nashville hotel || MARRIOTT NASHVILLE TN");
    expect(stored[1].memo).toBe("GENERAL | TRAVEL | Marriott | Crew dinner || MARRIOTT NASHVILLE TN");
  });
});

describe("memo and citation", () => {
  it("builds the house memo with the line's own bank text and values", () => {
    const line = { txn_date: "2026-11-23", amount_cents: -3820, bank_description: "UBER *TRIP HELP.UBER.COM CA" };
    const memo = memoFor(line, { category: "Ground Transportation", event: "fall tour", bucket: "travel", payee: "Uber", detail: "Local rides {date}" });
    expect(memo).toBe("FALL TOUR | TRAVEL | Uber | Local rides 11/23/2026 || UBER *TRIP HELP.UBER.COM CA");
  });

  it("round-trips the basis citation", () => {
    const citation = basisCitation({ kind: "client_confirmed", note: "  Email of   Dec 3 " });
    expect(citation).toBe("Client confirmed: Email of Dec 3");
    expect(parseBasisCitation(citation)).toEqual({ kind: "client_confirmed", note: "Email of Dec 3" });
    expect(parseBasisCitation("Statement line 12")).toEqual({ kind: "", note: "" });
    expect(parseBasisCitation(null)).toEqual({ kind: "", note: "" });
  });

  it("starts the form from the suggestion, without the classifier's placeholders", () => {
    const unsupported = {
      suggested_category: UNCLASSIFIED,
      suggested_event: null,
      suggested_bucket: "HOLD",
      suggested_payee: "CHECK 1045",
      suggested_memo: "GENERAL | HOLD | CHECK 1045 | Pending support || CHECK 1045",
    };
    expect(initialClassification(unsupported, COA)).toEqual({ category: UNCLASSIFIED, event: "GENERAL", bucket: "", payee: "CHECK 1045", detail: "" });

    const ruled = {
      suggested_category: "Meals",
      suggested_event: "GENERAL",
      suggested_bucket: "MEALS",
      suggested_payee: "Low Tide Coffee",
      suggested_memo: "GENERAL | MEALS | Low Tide Coffee | Rehearsal coffee || SQ *LOW TIDE COFFEE",
    };
    expect(initialClassification(ruled, COA).category).toBe("Meals");
    // A suggestion that is not in this entity's chart is not carried into the form.
    expect(initialClassification({ ...ruled, suggested_category: "Rent" }, COA).category).toBe(UNCLASSIFIED);
  });
});

describe("status filters", () => {
  it("groups the decided statuses under Approved", () => {
    expect(matchesStatusFilter("batched", "approved")).toBe(true);
    expect(matchesStatusFilter("posted", "approved")).toBe(true);
    expect(matchesStatusFilter("client_question", "open")).toBe(false);
    expect(matchesStatusFilter("dismissed", "all")).toBe(true);
  });

  it("reads filter names and raw statuses from a link, and ignores anything else", () => {
    expect(parseStatusFilter("client_question")).toBe("client");
    expect(parseStatusFilter("BATCHED")).toBe("approved");
    expect(parseStatusFilter("bogus")).toBeNull();
    expect(parseStatusFilter(undefined)).toBeNull();
  });
});
