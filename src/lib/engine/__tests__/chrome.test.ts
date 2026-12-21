import { describe, expect, it } from "vitest";

import { DEFAULT_POSTING_RULES, withDefaults } from "@/lib/db/defaults";
import type { Entity, HoldItem, QboActionBatch, QboActionItem } from "@/lib/db/types";
import { hasEmDash } from "@/lib/format";

import {
  batchToJson,
  buildChromePrompt,
  buildReconPrompt,
  clampBatchSize,
  clearedBreakdown,
  HARD_STOPS,
  isReconDifferenceNote,
  itemStatusLabel,
  parseRunReport,
  planBatches,
  qboAmount,
  qboSplits,
  qboStatementBalance,
  reconDifferenceNote,
  reconParams,
  reconReadiness,
  signedDecimal,
  splitsFoot,
  verifyRunReport,
} from "../chrome";
import { account, cardAccount, entity } from "./fixtures";

const BATCH_ID = "3f2a9c1e-77b4-4d20-a1c5-0e9b6f4d2a10";

const memo = (payee: string, text: string) => `GENERAL | TRAVEL | ${payee} | Nov 2026 || ${text}`;

function item(seq: number, date: string, dollars: number, description: string, extra: Partial<QboActionItem> = {}): QboActionItem {
  return withDefaults("qbo_action_items", {
    id: `i${seq}`,
    batch_id: BATCH_ID,
    entity_id: "e1",
    seq,
    match_date: date,
    match_amount_cents: Math.round(dollars * 100),
    match_description: description,
    target_category: "Airfare",
    memo: memo("Delta", description),
    payee_blank: true,
    ...extra,
  });
}

const items: QboActionItem[] = [
  item(1, "2026-11-03", -412.6, "DELTA AIR LINES 0061188274410 ATLANTA GA"),
  item(2, "2026-11-05", -86.2, "TST* JUNIPER KITCHEN", { target_category: "Meals", memo: "GENERAL | MEALS | Juniper Kitchen | Client lunch || TST* JUNIPER KITCHEN" }),
  item(3, "2026-11-14", 2204.87, "AUTOPAY PAYMENT - THANK YOU", {
    target_category: "Operating Checking (4471)",
    memo: "TRANSFER | CC PAYMENT | Meridian Card | Autopay || AUTOPAY PAYMENT - THANK YOU",
  }),
];

const sum = items.reduce((s, i) => s + i.match_amount_cents, 0);

const batch: QboActionBatch = withDefaults("qbo_action_batches", {
  id: BATCH_ID,
  entity_id: "e1",
  account_id: "a2",
  period: "2026-11",
  batch_no: 2,
  status: "approved",
  control_count: items.length,
  control_sum_cents: sum,
  approved_by: "Test CPA",
  approved_at: "2026-12-01T15:00:00.000Z",
});

const vendorEntity: Entity = {
  ...entity,
  qbo_company_name: "Test Music QBO",
  posting_rules: { ...DEFAULT_POSTING_RULES, blank_vendor_on_feed: false },
};

const goodReport = (over: { sum?: string; count?: string; id?: string; rows?: string[] } = {}) =>
  [
    "ZEMA RUN REPORT",
    `batch: ${over.id ?? BATCH_ID}`,
    `lines_done: ${over.count ?? "3"}`,
    `sum_done: ${over.sum ?? signedDecimal(sum)}`,
    ...(over.rows ?? ["1 | done", "2 | done", "3 | done"]),
    "END REPORT",
  ].join("\n");

describe("amounts and balances as QBO shows them", () => {
  it("shows money out as Spent and money in as Received, unsigned", () => {
    expect(qboAmount(-8620)).toEqual({ column: "Spent", text: "$86.20", signed: "-86.20" });
    expect(qboAmount(220487)).toEqual({ column: "Received", text: "$2,204.87", signed: "2204.87" });
  });

  it("enters a credit card balance as a positive number and leaves a bank balance alone", () => {
    expect(qboStatementBalance(cardAccount, -481_237)).toBe(481_237);
    expect(qboStatementBalance(cardAccount, 2_500)).toBe(-2_500);
    expect(qboStatementBalance(account, 1_250_000)).toBe(1_250_000);
    expect(Object.is(qboStatementBalance(cardAccount, 0), 0)).toBe(true);
  });

  it("shows split lines relative to the parent in either storage convention", () => {
    const signed = [
      { category: "Loan Payable", amount_cents: -100_000, memo: "Principal" },
      { category: "Interest Expense", amount_cents: -25_000, memo: "Interest" },
    ];
    const positive = signed.map((s) => ({ ...s, amount_cents: -s.amount_cents }));
    expect(qboSplits(-125_000, signed).map((s) => s.amount_cents)).toEqual([100_000, 25_000]);
    expect(qboSplits(-125_000, positive).map((s) => s.amount_cents)).toEqual([100_000, 25_000]);
    expect(splitsFoot(-125_000, signed)).toBe(true);
    expect(splitsFoot(-125_000, positive)).toBe(true);
    expect(splitsFoot(-125_000, [{ category: "X", amount_cents: -100_000, memo: "" }])).toBe(false);
    expect(splitsFoot(-125_000, null)).toBe(true);
  });
});

describe("planBatches", () => {
  const hold = (id: string, date: string, cents: number): Pick<HoldItem, "id" | "txn_date" | "amount_cents" | "bank_description"> => ({
    id,
    txn_date: date,
    amount_cents: cents,
    bank_description: `LINE ${id}`,
  });

  it("keeps the batch size between 5 and 10", () => {
    expect(clampBatchSize(2)).toBe(5);
    expect(clampBatchSize(8)).toBe(8);
    expect(clampBatchSize(40)).toBe(10);
    expect(clampBatchSize(undefined, 6)).toBe(6);
    expect(clampBatchSize(Number.NaN)).toBe(8);
  });

  it("orders by date, chunks, and carries a count and a signed sum per batch", () => {
    const holds = Array.from({ length: 13 }, (_, i) => hold(`h${String(i).padStart(2, "0")}`, `2026-11-${String(28 - i).padStart(2, "0")}`, -(i + 1) * 100));
    const plans = planBatches(holds, 8);
    expect(plans.map((p) => p.control_count)).toEqual([8, 5]);
    expect(plans[0].holds[0].txn_date).toBe("2026-11-16");
    expect(plans[1].holds.at(-1)?.txn_date).toBe("2026-11-28");
    expect(plans[0].control_sum_cents + plans[1].control_sum_cents).toBe(holds.reduce((s, h) => s + h.amount_cents, 0));
    expect(plans[1].control_sum_cents).toBe(plans[1].holds.reduce((s, h) => s + h.amount_cents, 0));
  });

  it("clamps an out-of-range size instead of making one huge batch", () => {
    const holds = Array.from({ length: 12 }, (_, i) => hold(`h${i}`, "2026-11-10", -100));
    expect(planBatches(holds, 50).map((p) => p.control_count)).toEqual([10, 2]);
    expect(planBatches(holds, 1).map((p) => p.control_count)).toEqual([5, 5, 2]);
    expect(planBatches([], 8)).toEqual([]);
  });
});

describe("buildChromePrompt", () => {
  const prompt = buildChromePrompt({ batch, items, entity, account: cardAccount });

  it("names the QBO company, the masked account and where to work", () => {
    expect(prompt).toContain("QBO company: Test Music LLC");
    expect(prompt).toContain("Business Card ...2055 (credit card)");
    expect(prompt).toContain('Select the account "Business Card (2055)" (ending in 2055)');
    expect(prompt).toContain("Transactions > Bank transactions");
    expect(prompt).toContain("For Review");
    expect(prompt).toContain(`Batch id: ${BATCH_ID}`);
  });

  it("uses the QBO company name when the entity has one", () => {
    expect(buildChromePrompt({ batch, items, entity: vendorEntity, account: cardAccount })).toContain('exactly "Test Music QBO"');
  });

  it("never shows more than the last four digits of an account number", () => {
    const leaky = { ...cardAccount, account_mask: "2055", qbo_account_name: "Meridian Card 4111111111112055" };
    const text = buildChromePrompt({ batch, items, entity, account: leaky });
    expect(text).not.toContain("4111111111112055");
    expect(text).toContain("Meridian Card ...2055");
  });

  it("lists every line in order with exact match criteria, category, memo and payee rule", () => {
    const at = (needle: string) => prompt.indexOf(needle);
    expect(at("LINE 1 of 3")).toBeGreaterThan(0);
    expect(at("LINE 1 of 3")).toBeLessThan(at("LINE 2 of 3"));
    expect(at("LINE 2 of 3")).toBeLessThan(at("LINE 3 of 3"));

    expect(prompt).toContain("Match date: 11/03/2026");
    expect(prompt).toContain("Match amount: Spent $412.60 (signed -412.60)");
    expect(prompt).toContain("Bank description: DELTA AIR LINES 0061188274410 ATLANTA GA");
    expect(prompt).toContain("Target category: Airfare");
    expect(prompt).toContain(`Memo (paste exactly): ${memo("Delta", "DELTA AIR LINES 0061188274410 ATLANTA GA")}`);

    expect(prompt).toContain("Match date: 11/14/2026");
    expect(prompt).toContain("Match amount: Received $2,204.87 (signed 2204.87)");
    expect(prompt).toContain("Target category: Meals");
  });

  it("keeps Vendor/Payee blank when the entity rule says so", () => {
    expect(prompt.match(/Vendor\/Payee: Leave Vendor\/Payee blank/g)).toHaveLength(3);
    expect(prompt).not.toContain("Select the Vendor/Payee");
    // The entity rule wins even if a line was written with a payee.
    const stray = [item(1, "2026-11-03", -10, "X", { payee_blank: false, payee: "Delta" })];
    expect(buildChromePrompt({ batch, items: stray, entity, account: cardAccount })).not.toContain('Select the Vendor/Payee "Delta"');
  });

  it("names the payee to select when the entity keeps vendors on feed lines", () => {
    const withPayee = [
      item(1, "2026-11-03", -412.6, "DELTA AIR LINES", { payee_blank: false, payee: "Delta Air Lines" }),
      item(2, "2026-11-04", -20, "UNKNOWN", { payee_blank: false, payee: null }),
    ];
    const text = buildChromePrompt({ batch, items: withPayee, entity: vendorEntity, account: cardAccount });
    expect(text).toContain('Vendor/Payee: Select the Vendor/Payee "Delta Air Lines" from the list.');
    expect(text).toContain("do not create a new vendor");
    expect(text).toContain("Leave Vendor/Payee blank: no payee was decided for this line.");
  });

  it("writes out split lines and the total they must reach", () => {
    const split = [
      item(1, "2026-11-15", -1250, "ACH DEBIT HARBOR EQUIPMENT LOAN", {
        target_category: "-Split-",
        splits: [
          { category: "Equipment Loan Payable", amount_cents: -100_000, memo: "Principal" },
          { category: "Interest Expense", amount_cents: -25_000, memo: "Interest" },
        ],
      }),
    ];
    const text = buildChromePrompt({ batch, items: split, entity, account });
    expect(text).toContain("split into 2 lines (use Split). The split lines must total $1,250.00 exactly:");
    expect(text).toContain("1. Category: Equipment Loan Payable | Amount: 1,000.00 | Memo: Principal");
    expect(text).toContain("2. Category: Interest Expense | Amount: 250.00 | Memo: Interest");
  });

  it.each([
    ["never delete or exclude", /Never delete or exclude a transaction\./],
    ["never touch bank rules", /Never create, edit or accept bank rules\./],
    ["never change an amount or date", /Never change an amount or a date\./],
    ["no QBO suggestion that differs", /Do not accept QBO's suggested match or category if it differs from the instruction\./],
    ["stop the batch on a mismatch or a missing line", /Stop the whole batch and report if any amount or date does not match exactly, or a line cannot be found\./],
    ["only these lines", /Do only these lines and nothing else\./],
  ])("states the hard stop: %s", (_name, pattern) => {
    expect(prompt).toMatch(pattern);
  });

  it("gives a reason for every hard stop", () => {
    expect(HARD_STOPS).toHaveLength(6);
    for (const stop of HARD_STOPS) {
      expect(stop.reason.length).toBeGreaterThan(20);
      const at = prompt.indexOf(stop.rule);
      expect(at).toBeGreaterThan(0);
      expect(prompt.slice(at, at + stop.rule.length + stop.reason.length + 20)).toContain(`Reason: ${stop.reason}`);
    }
  });

  it("states the control totals and asks for the fixed run report", () => {
    expect(prompt).toContain(`Control totals: 3 lines, signed sum ${signedDecimal(sum)}`);
    expect(prompt).toContain("ZEMA RUN REPORT");
    expect(prompt).toContain(`batch: ${BATCH_ID}`);
    expect(prompt).toContain("lines_done:");
    expect(prompt).toContain("sum_done:");
    expect(prompt).toContain("2 | not_found | <note>");
    expect(prompt).toContain("3 | mismatch | <what QBO showed>");
    expect(prompt).toContain("END REPORT");
    expect(prompt).toContain(`lines_done 3 and sum_done ${signedDecimal(sum)}`);
  });

  it("is not accepted as a run report if the prompt itself is pasted back", () => {
    const parsed = parseRunReport(prompt);
    expect(parsed.ok).toBe(false);
    expect(verifyRunReport(batch, items, parsed).canVerify).toBe(false);
  });

  it("contains no em dashes or en dashes, even when the source text does", () => {
    const dashed = [
      item(1, "2026-11-03", -10, "CAF\u00c9 \u2014 PARIS", { memo: "GENERAL | MEALS | Caf\u00e9 | Nov 1\u20133 || CAF\u00c9 \u2014 PARIS" }),
    ];
    const noted: Entity = { ...entity, posting_rules: { ...DEFAULT_POSTING_RULES, notes: "Royalties \u2014 by source" } };
    for (const text of [
      prompt,
      buildChromePrompt({ batch, items: dashed, entity: noted, account: cardAccount }),
      JSON.stringify(batchToJson({ batch, items: dashed, entity: noted, account: cardAccount })),
    ]) {
      expect(hasEmDash(text)).toBe(false);
    }
  });
});

describe("parseRunReport", () => {
  it("reads a clean report", () => {
    const r = parseRunReport(goodReport());
    expect(r.ok).toBe(true);
    expect(r.errors).toEqual([]);
    expect(r.batchId).toBe(BATCH_ID);
    expect(r.linesDone).toBe(3);
    expect(r.sumDoneCents).toBe(sum);
    expect(r.lines).toEqual([
      { seq: 1, status: "done", note: null },
      { seq: 2, status: "done", note: null },
      { seq: 3, status: "done", note: null },
    ]);
  });

  it("tolerates prose around the report, odd spacing, case and chat formatting", () => {
    const messy = [
      "All three lines are categorized. Here is the report you asked for:",
      "",
      "```",
      "**Zema  Run Report**",
      `Batch ID:   ${BATCH_ID.toUpperCase()}`,
      "Lines Done : 3",
      "SUM_DONE = $1,706.07",
      "- 1|DONE",
      "- 2 |  Done  | payee field was pre-filled, cleared it",
      "| 3 | done | |",
      "end report",
      "```",
      "",
      "1. Let me know if you want the next batch.",
    ].join("\r\n");
    const r = parseRunReport(messy);
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.batchId).toBe(BATCH_ID);
    expect(r.linesDone).toBe(3);
    expect(r.sumDoneCents).toBe(170_607);
    expect(r.lines.map((l) => l.status)).toEqual(["done", "done", "done"]);
    expect(r.lines[1].note).toBe("payee field was pre-filled, cleared it");
    expect(r.lines[2].note).toBeNull();
  });

  it("reads negative sums however they are written", () => {
    const read = (s: string) => parseRunReport(goodReport({ sum: s })).sumDoneCents;
    expect(read("-1234.56")).toBe(-123_456);
    expect(read("-1,234.56")).toBe(-123_456);
    expect(read("($1,234.56)")).toBe(-123_456);
    expect(read("-$1,234.56 USD")).toBe(-123_456);
    expect(read("\u22121234.56")).toBe(-123_456);
    expect(read("0.00")).toBe(0);
  });

  it("reads not_found, mismatch and skipped rows with their notes", () => {
    const r = parseRunReport(
      goodReport({
        count: "1",
        sum: "-412.60",
        rows: [
          "1 | done",
          "2 | not found | searched 11/05/2026 Spent $86.20, no row",
          "3 | MISMATCH | QBO showed 11/14/2026 Received $2,204.78",
          "4 | skipped | not attempted, batch stopped at line 3",
        ],
      }),
    );
    expect(r.ok).toBe(true);
    expect(r.lines).toEqual([
      { seq: 1, status: "done", note: null },
      { seq: 2, status: "not_found", note: "searched 11/05/2026 Spent $86.20, no row" },
      { seq: 3, status: "mismatch", note: "QBO showed 11/14/2026 Received $2,204.78" },
      { seq: 4, status: "skipped", note: "not attempted, batch stopped at line 3" },
    ]);
  });

  it("uses the last report when the reply quotes the instructions first", () => {
    const quoted = [
      "You asked for this format:",
      "ZEMA RUN REPORT",
      "batch: <batch id>",
      "lines_done: <n>",
      "END REPORT",
      "",
      "Here it is:",
      goodReport(),
    ].join("\n");
    const r = parseRunReport(quoted);
    expect(r.ok).toBe(true);
    expect(r.linesDone).toBe(3);
  });

  it("accepts a report without the header and footer when every field is there", () => {
    const r = parseRunReport(`batch: ${BATCH_ID}\nlines_done: 3\nsum_done: ${signedDecimal(sum)}\n1 | done\n2 | done\n3 | done`);
    expect(r.ok).toBe(true);
  });

  it("returns a clear error list for a malformed report", () => {
    expect(parseRunReport("").errors).toEqual(["Paste the run report first."]);
    expect(parseRunReport("   ").ok).toBe(false);

    const prose = parseRunReport("I categorized everything, it all looked fine.");
    expect(prose.ok).toBe(false);
    expect(prose.errors).toEqual([
      'The report has no "batch:" line.',
      'The report has no "lines_done:" line.',
      'The report has no "sum_done:" line.',
      'The report has no line rows such as "1 | done".',
    ]);

    const bad = parseRunReport(
      ["ZEMA RUN REPORT", "batch: <batch id>", "lines_done: three", "sum_done: about a thousand", "1 | finished-ish", "2 | done", "2 | done", "END REPORT"].join("\n"),
    );
    expect(bad.ok).toBe(false);
    expect(bad.batchId).toBeNull();
    expect(bad.linesDone).toBeNull();
    expect(bad.sumDoneCents).toBeNull();
    expect(bad.errors.join("\n")).toMatch(/batch id could not be read/);
    expect(bad.errors.join("\n")).toMatch(/lines_done is not a whole number: "three"/);
    expect(bad.errors.join("\n")).toMatch(/sum_done is not an amount: "about a thousand"/);
    expect(bad.errors.join("\n")).toMatch(/Line 1: the status "finished-ish" is not one of/);
    expect(bad.errors.join("\n")).toMatch(/Line 2 appears more than once/);
  });

  it("strips dashes from notes it stores", () => {
    const r = parseRunReport(goodReport({ rows: ["1 | done | cleared payee \u2014 was pre-filled", "2 | done", "3 | done"] }));
    expect(hasEmDash(r.lines[0].note ?? "")).toBe(false);
  });
});

describe("verifyRunReport", () => {
  it("allows verification only when every line is done and the totals equal the control totals", () => {
    const v = verifyRunReport(batch, items, parseRunReport(goodReport()));
    expect(v.canVerify).toBe(true);
    expect(v.problems).toEqual([]);
    expect(v).toMatchObject({
      batchIdMatches: true,
      allDone: true,
      countMatches: true,
      sumMatches: true,
      controlCount: 3,
      controlSumCents: sum,
      reportedCount: 3,
      reportedSumCents: sum,
      doneCount: 3,
      doneSumCents: sum,
    });
    expect(v.lines.map((l) => [l.itemId, l.status])).toEqual([
      ["i1", "done"],
      ["i2", "done"],
      ["i3", "done"],
    ]);
  });

  it("refuses a sum that is off by one cent", () => {
    const v = verifyRunReport(batch, items, parseRunReport(goodReport({ sum: signedDecimal(sum + 1) })));
    expect(v.canVerify).toBe(false);
    expect(v.sumMatches).toBe(false);
    expect(v.countMatches).toBe(true);
    expect(v.allDone).toBe(true);
    expect(v.problems.join(" ")).toMatch(/sum_done is \$1,706\.08\. The control total is \$1,706\.07, a difference of \$0\.01\./);
  });

  it("refuses a sum with the sign flipped and says so", () => {
    const spend = [item(1, "2026-11-03", -412.6, "DELTA"), item(2, "2026-11-05", -86.2, "JUNIPER")];
    const b = { ...batch, control_count: 2, control_sum_cents: -49_880 };
    const v = verifyRunReport(b, spend, parseRunReport(goodReport({ count: "2", sum: "498.80", rows: ["1 | done", "2 | done"] })));
    expect(v.canVerify).toBe(false);
    expect(v.problems.join(" ")).toMatch(/opposite sign/);
  });

  it("refuses a wrong line count", () => {
    const v = verifyRunReport(batch, items, parseRunReport(goodReport({ count: "2" })));
    expect(v.canVerify).toBe(false);
    expect(v.countMatches).toBe(false);
    expect(v.problems.join(" ")).toMatch(/lines_done is 2\. The control count is 3\./);
    expect(v.problems.join(" ")).toMatch(/says lines_done 2 but marks 3 lines done/);
  });

  it("refuses a report for another batch", () => {
    const v = verifyRunReport(batch, items, parseRunReport(goodReport({ id: "11111111-2222-4333-a444-555555555555" })));
    expect(v.canVerify).toBe(false);
    expect(v.batchIdMatches).toBe(false);
    expect(v.problems[0]).toMatch(/not this batch/);
  });

  it("matches the batch id without regard to case", () => {
    expect(verifyRunReport(batch, items, parseRunReport(goodReport({ id: BATCH_ID.toUpperCase() }))).canVerify).toBe(true);
  });

  it("maps each reported line onto the batch and refuses when any line is not done", () => {
    const report = goodReport({
      count: "1",
      sum: "-412.60",
      rows: ["1 | done", "2 | not_found | no such row", "3 | mismatch | QBO showed Received $2,204.78"],
    });
    const v = verifyRunReport(batch, items, parseRunReport(report));
    expect(v.canVerify).toBe(false);
    expect(v.allDone).toBe(false);
    expect(v.doneCount).toBe(1);
    expect(v.doneSumCents).toBe(-41_260);
    expect(v.lines).toEqual([
      { itemId: "i1", seq: 1, reportStatus: "done", status: "done", note: null },
      { itemId: "i2", seq: 2, reportStatus: "not_found", status: "skipped", note: "Not found in For Review: no such row" },
      { itemId: "i3", seq: 3, reportStatus: "mismatch", status: "mismatch", note: "Mismatch: QBO showed Received $2,204.78" },
    ]);
    expect(itemStatusLabel(v.lines[1].status, v.lines[1].note)).toBe("Not found");
    expect(itemStatusLabel(v.lines[2].status, v.lines[2].note)).toBe("Mismatch");
  });

  it("refuses when a line is missing from the report and leaves that line as it was", () => {
    const v = verifyRunReport(batch, items, parseRunReport(goodReport({ count: "2", sum: "-498.80", rows: ["1 | done", "2 | done"] })));
    expect(v.canVerify).toBe(false);
    expect(v.lines[2]).toMatchObject({ reportStatus: "missing", status: "pending" });
    expect(v.problems).toContain("Line 3 is not in the report.");
  });

  it("refuses when the report lists a line that is not in the batch", () => {
    const v = verifyRunReport(batch, items, parseRunReport(goodReport({ count: "4", rows: ["1 | done", "2 | done", "3 | done", "4 | done"] })));
    expect(v.canVerify).toBe(false);
    expect(v.problems).toContain("The report lists line 4, which is not in this batch.");
  });

  it("refuses a malformed report outright", () => {
    const v = verifyRunReport(batch, items, parseRunReport("done, all good"));
    expect(v.canVerify).toBe(false);
    expect(v.problems.length).toBeGreaterThan(0);
  });

  it("refuses when the batch's own control totals do not agree with its lines", () => {
    const tampered = { ...batch, control_sum_cents: sum - 500 };
    const v = verifyRunReport(tampered, items, parseRunReport(goodReport({ sum: signedDecimal(sum - 500) })));
    expect(v.canVerify).toBe(false);
    expect(v.problems.join(" ")).toMatch(/control totals no longer agree/);
  });
});

describe("reconciliation card", () => {
  const ap = {
    account_id: "a2",
    period: "2026-11",
    statement_end_date: "2026-11-25",
    ending_balance_cents: -481_237,
    opening_balance_cents: -310_020,
    tieout_run_at: "2026-12-02T10:00:00.000Z",
    unexplained_cents: 0,
  };
  const prompt = buildReconPrompt({
    entity,
    account: cardAccount,
    accountPeriod: ap,
    expectedClearedCount: 21,
    cleared: clearedBreakdown([{ amount_cents: -5_000 }, { amount_cents: -2_500 }, { amount_cents: 220_487 }]),
  });

  it("gives the statement parameters the way QBO expects them", () => {
    expect(prompt).toContain("QBO company: Test Music LLC");
    expect(prompt).toContain("Business Card ...2055 (credit card)");
    expect(prompt).toContain("Transactions > Reconcile");
    expect(prompt).toContain("Statement Ending Date: 11/25/2026");
    expect(prompt).toContain("Ending Balance: 4,812.37");
    expect(prompt).not.toContain("(4,812.37)");
    expect(prompt).not.toContain("-4,812.37");
    expect(prompt).toContain("positive number");
    expect(prompt).toContain("Beginning Balance QBO should already show: 3,100.20");
    expect(prompt).toContain("Expected cleared transactions: 21");
    expect(prompt).toContain("Charges and cash advances: 2, totaling $75.00");
    expect(prompt).toContain("Payments and credits: 1, totaling $2,204.87");
  });

  it("leaves a bank balance signed as it is stored", () => {
    const bank = buildReconPrompt({
      entity,
      account,
      accountPeriod: { ...ap, ending_balance_cents: 1_250_000, opening_balance_cents: 990_000 },
      expectedClearedCount: 40,
    });
    expect(bank).toContain("Ending Balance: 12,500.00");
    expect(bank).not.toContain("positive number");
    expect(reconParams({ entity, account, accountPeriod: { ...ap, ending_balance_cents: -5_000 }, expectedClearedCount: 1 }).endingBalance).toBe("-50.00");
  });

  it("states the strict rule: finish only at exactly $0.00 with zero adjustments", () => {
    expect(prompt).toContain("Finish ONLY when the Difference is exactly $0.00 with zero adjustments.");
    expect(prompt).toContain("If the Difference is not $0.00: do not click Finish.");
    expect(prompt).toContain('Never use "Finish now" with an adjustment entry');
    expect(prompt).toContain("stop and report the exact Difference and the first few uncleared items");
    expect(prompt).toContain("ZEMA RECON REPORT");
  });

  it("contains no em dashes or en dashes", () => {
    expect(hasEmDash(prompt)).toBe(false);
  });

  it("is ready only when the tie-out ran, nothing is unexplained and every line is posted and verified", () => {
    expect(reconReadiness(ap, [], [])).toEqual({ ready: true, reasons: [] });
    expect(reconReadiness(ap, [{ account_id: "a2", period: "2026-11", status: "posted" }], [{ account_id: "a2", period: "2026-11", status: "verified" }]).ready).toBe(true);

    expect(reconReadiness({ ...ap, tieout_run_at: null }, [], []).reasons).toEqual(["The tie-out has not been run for this month."]);
    expect(reconReadiness({ ...ap, unexplained_cents: 1_234 }, [], []).reasons[0]).toMatch(/\$12\.34 unexplained/);
    expect(reconReadiness(ap, [{ account_id: "a2", period: "2026-11", status: "open" }], []).reasons).toEqual(["1 hold still needs a decision."]);
    expect(reconReadiness(ap, [{ account_id: "a2", period: "2026-11", status: "approved" }], []).reasons).toEqual([
      "1 approved line has not been batched and posted yet.",
    ]);
    for (const status of ["draft", "approved", "in_progress"] as const) {
      expect(reconReadiness(ap, [], [{ account_id: "a2", period: "2026-11", status }]).reasons).toEqual(["1 batch is not verified in QBO yet."]);
    }
    // A failed batch does not block by itself, and other accounts and months are ignored.
    expect(reconReadiness(ap, [], [{ account_id: "a2", period: "2026-11", status: "failed" }]).ready).toBe(true);
    expect(reconReadiness(ap, [{ account_id: "a1", period: "2026-11", status: "open" }], [{ account_id: "a2", period: "2026-10", status: "draft" }]).ready).toBe(true);
  });

  it("records a typed Difference other than zero as a note that is recognized later", () => {
    const note = reconDifferenceNote(-1_234, "Two checks look uncleared \u2014 will recheck");
    expect(note).toContain("QBO showed a Difference of ($12.34).");
    expect(note).toContain("Not verified");
    expect(hasEmDash(note)).toBe(false);
    expect(isReconDifferenceNote(note)).toBe(true);
    expect(isReconDifferenceNote("QBO reconcile screen showed $0.00 difference.")).toBe(false);
    expect(isReconDifferenceNote(null)).toBe(false);
  });
});

describe("batchToJson", () => {
  const json = batchToJson({ batch, items, entity, account: cardAccount });

  it("carries the batch, the masked account and the control totals", () => {
    expect(json).toMatchObject({
      schema: "zema.qbo_action_batch.v1",
      batch_id: BATCH_ID,
      batch_no: 2,
      period: "2026-11",
      status: "approved",
      qbo_company: "Test Music LLC",
      account: { name: "Business Card", mask: "...2055", qbo_account_name: "Business Card (2055)", type: "credit_card" },
      control_totals: { count: 3, sum_cents: sum, sum: signedDecimal(sum) },
    });
    expect(json.hard_stops).toHaveLength(6);
  });

  it("lists each line with match date, match amount, description, category, memo, payee flag and splits", () => {
    expect(json.lines).toHaveLength(3);
    expect(json.lines[0]).toEqual({
      seq: 1,
      match_date: "2026-11-03",
      match_date_qbo: "11/03/2026",
      match_amount_cents: -41_260,
      match_amount: "-412.60",
      qbo_column: "Spent",
      qbo_amount: "$412.60",
      description: "DELTA AIR LINES 0061188274410 ATLANTA GA",
      target_category: "Airfare",
      memo: memo("Delta", "DELTA AIR LINES 0061188274410 ATLANTA GA"),
      payee_blank: true,
      payee: null,
      splits: [],
      status: "pending",
    });
    expect(json.lines[2]).toMatchObject({ qbo_column: "Received", qbo_amount: "$2,204.87", match_amount: "2204.87" });
  });

  it("carries the payee only when the entity keeps vendors on feed lines", () => {
    const line = item(1, "2026-11-03", -10, "X", { payee_blank: false, payee: "Delta Air Lines" });
    expect(batchToJson({ batch, items: [line], entity: vendorEntity, account: cardAccount }).lines[0]).toMatchObject({
      payee_blank: false,
      payee: "Delta Air Lines",
    });
    expect(batchToJson({ batch, items: [line], entity, account: cardAccount }).lines[0]).toMatchObject({ payee_blank: true, payee: null });
  });

  it("survives a round trip through JSON", () => {
    expect(JSON.parse(JSON.stringify(json))).toEqual(json);
  });
});
