import { describe, expect, it } from "vitest";

import { normalizeText, UNCLASSIFIED } from "@/lib/engine/rules";

import {
  amountRangeLabel,
  BLANK_RULE_FORM,
  categoryGroups,
  cleanRuleInput,
  draftRule,
  isPlaceholderCategory,
  ruleBlockers,
  ruleFormFrom,
  ruleInputFrom,
  ruleMatchesLine,
  ruleMemoExample,
  runBacktest,
  sameMatch,
  SPLIT_CATEGORY,
  suggestPattern,
  type HistoryLine,
  type RuleInput,
} from "./rule-logic";

const COA = ["Ground Transportation", "Meals", "Software & Subscriptions", "Uncategorized Expense"];
const ctx = { coaNames: COA, accountIds: ["acct-checking", "acct-card"] };

const uber: RuleInput = {
  name: "Uber rides under $150",
  pattern: "UBER",
  match_field: "description",
  match_type: "contains",
  direction: "outflow",
  amount_min_cents: null,
  amount_max_cents: 15000,
  account_id: null,
  target_category: "Ground Transportation",
  event: "general",
  bucket: "travel",
  payee_label: "Uber",
  detail_template: "Local rides {date}",
  pre_approved: true,
};

const fields = (input: RuleInput) => ruleBlockers(input, ctx).map((b) => b.field);

function line(over: Partial<HistoryLine>): HistoryLine {
  return {
    id: "l1",
    description: "UBER *TRIP HELP.UBER.COM CA",
    memo: null,
    amount_cents: -3820,
    account_id: "acct-checking",
    posted_date: "2026-11-23",
    decided_category: null,
    period: "2026-11",
    line_no: 19,
    category_source: null,
    source_ref: null,
    hold_status: null,
    ...over,
  };
}

describe("placeholder categories", () => {
  it("treats the classifier's and QBO's catch-alls as no classification", () => {
    expect(isPlaceholderCategory(UNCLASSIFIED)).toBe(true);
    expect(isPlaceholderCategory(SPLIT_CATEGORY)).toBe(true);
    expect(isPlaceholderCategory("Uncategorized Expense")).toBe(true);
    expect(isPlaceholderCategory("Uncategorised Income")).toBe(true);
    expect(isPlaceholderCategory("Meals")).toBe(false);
  });

  it("leaves them out of the category select", () => {
    const groups = categoryGroups([
      { name: "Meals", account_type: "Expenses" },
      { name: "Uncategorized Expense", account_type: "Expenses" },
      { name: "Ground Transportation", account_type: "Expenses" },
    ]);
    expect(groups).toEqual([{ type: "Expenses", names: ["Ground Transportation", "Meals"] }]);
  });
});

describe("rule checks", () => {
  it("accepts a complete rule", () => {
    expect(ruleBlockers(uber, ctx)).toEqual([]);
  });

  it("lists what a blank form is missing, in form order", () => {
    expect(fields(ruleInputFrom({ ...BLANK_RULE_FORM, detail_template: "" }))).toEqual([
      "name",
      "pattern",
      "target_category",
      "bucket",
      "payee_label",
      "detail_template",
    ]);
  });

  it("refuses a pattern that would match almost anything, and a broken regular expression", () => {
    expect(fields({ ...uber, pattern: "A*" })).toEqual(["pattern"]);
    expect(fields({ ...uber, match_type: "regex", pattern: "UBER (" })).toEqual(["pattern"]);
    expect(fields({ ...uber, match_type: "regex", pattern: "UBER\\W+TRIP" })).toEqual([]);
  });

  it("refuses bad amount limits", () => {
    expect(fields({ ...uber, amount_min_cents: 20000 })).toEqual(["amount"]);
    expect(fields({ ...uber, amount_max_cents: -1 })).toEqual(["amount"]);
    expect(fields(ruleInputFrom({ ...ruleFormFrom(uber), amount_max: "abc" }))).toEqual(["amount"]);
  });

  it("refuses an account of another entity and a category that is not a real account here", () => {
    expect(fields({ ...uber, account_id: "acct-of-another-entity" })).toEqual(["account"]);
    expect(fields({ ...uber, target_category: UNCLASSIFIED })).toEqual(["target_category"]);
    expect(fields({ ...uber, target_category: "Uncategorized Expense" })).toEqual(["target_category"]);
    expect(fields({ ...uber, target_category: "Rent" })).toEqual(["target_category"]);
  });

  it("stores EVENT and BUCKET in capitals and strips dashes", () => {
    const clean = cleanRuleInput({ ...uber, event: " fall tour ", bucket: "travel", payee_label: "Uber \u2014 rides", account_id: "" as unknown as null });
    expect(clean.event).toBe("FALL TOUR");
    expect(clean.bucket).toBe("TRAVEL");
    expect(clean.payee_label).not.toMatch(/[\u2013\u2014]/);
    expect(clean.account_id).toBeNull();
  });
});

describe("form values", () => {
  it("reads typed dollars as cents and blank as no limit", () => {
    const input = ruleInputFrom({ ...ruleFormFrom(uber), amount_min: "", amount_max: "150" });
    expect(input.amount_min_cents).toBeNull();
    expect(input.amount_max_cents).toBe(15000);
    expect(ruleFormFrom(uber).amount_max).toBe("150.00");
    expect(ruleFormFrom(uber).account_id).toBe("");
  });

  it("labels the amount range", () => {
    expect(amountRangeLabel(null, null)).toBe("Any amount");
    expect(amountRangeLabel(null, 15000)).toBe("Up to $150.00");
    expect(amountRangeLabel(5000, null)).toBe("$50.00 and above");
    expect(amountRangeLabel(5000, 15000)).toBe("$50.00 to $150.00");
    expect(amountRangeLabel(1500, 1500)).toBe("Exactly $15.00");
  });

  it("shows the memo a matching line would carry", () => {
    const form = ruleFormFrom(uber);
    expect(ruleMemoExample(form, { posted_date: "2026-11-23", amount_cents: -3820, description: "UBER *TRIP HELP.UBER.COM CA" })).toBe(
      "GENERAL | TRAVEL | Uber | Local rides 11/23/2026 || UBER *TRIP HELP.UBER.COM CA",
    );
  });
});

describe("pattern suggestion", () => {
  it("suggests a pattern that really is inside every description", () => {
    const descriptions = ["UBER *TRIP HELP.UBER.COM CA", "UBER *TRIP HELP.UBER.COM CA 11/14"];
    const { pattern, match_type } = suggestPattern(descriptions);
    // The payee key is "UBER TRIP HELP": the bank's own punctuation is kept so the pattern is literally in the text.
    expect(pattern).toBe("UBER *TRIP HELP");
    expect(match_type).toBe("contains");
    for (const d of descriptions) expect(normalizeText(d)).toContain(pattern);
  });

  it("uses the whole payee key when the bank text contains it", () => {
    expect(suggestPattern(["COMCAST BUSINESS 8155 30 044 0099321"])).toEqual({ pattern: "COMCAST BUSINESS", match_type: "contains" });
    expect(suggestPattern(["SQ *LOW TIDE COFFEE ROASTERS"])).toEqual({ pattern: "LOW TIDE COFFEE", match_type: "contains" });
  });

  it("never narrows a payee down to the way it was paid", () => {
    const venmo = ["VENMO PAYMENT 1029384756 J HALVORSEN", "VENMO PAYMENT 1029388112 J HALVORSEN", "VENMO PAYMENT 1029391547 J HALVORSEN"];
    expect(suggestPattern(venmo)).toEqual({ pattern: "J HALVORSEN", match_type: "contains" });
    expect(suggestPattern([venmo[0]])).toEqual({ pattern: "J HALVORSEN", match_type: "contains" });

    // Nothing literal is narrower than "WIRE OUT" here, so every key word is kept in a regular expression.
    const wire = suggestPattern(["WIRE OUT 20261125 MERIDIAN STAGECRAFT LTD"]);
    expect(wire.match_type).toBe("regex");
    expect(wire.pattern).toContain("MERIDIAN");
    expect(new RegExp(wire.pattern, "i").test("WIRE OUT 20261202 MERIDIAN STAGECRAFT LTD")).toBe(true);
    expect(new RegExp(wire.pattern, "i").test("WIRE OUT 20261203 OTHER VENDOR")).toBe(false);
  });

  it("matches the line it was made from once it is a rule", () => {
    for (const description of ["COMCAST BUSINESS 8155 30 044 0099321", "SQ *LOW TIDE COFFEE ROASTERS", "VENMO PAYMENT 1029384756 J HALVORSEN"]) {
      const { pattern, match_type } = suggestPattern([description]);
      const rule = draftRule("ent-1", { ...uber, pattern, match_type, amount_max_cents: null });
      expect(ruleMatchesLine(rule, { description, amount_cents: -5000, account_id: "acct-checking" })).toBe(true);
    }
  });

  it("returns nothing for no text", () => {
    expect(suggestPattern([])).toEqual({ pattern: "", match_type: "contains" });
  });
});

describe("matching and backtest", () => {
  const rule = draftRule("ent-1", uber);

  it("respects direction, amount limits and the account scope", () => {
    const base = { description: "UBER *TRIP", amount_cents: -3820, account_id: "acct-checking" };
    expect(ruleMatchesLine(rule, base)).toBe(true);
    expect(ruleMatchesLine(rule, { ...base, amount_cents: 3820 })).toBe(false);
    expect(ruleMatchesLine(rule, { ...base, amount_cents: -15001 })).toBe(false);
    const cardOnly = draftRule("ent-1", { ...uber, account_id: "acct-card" });
    expect(ruleMatchesLine(cardOnly, base)).toBe(false);
  });

  it("treats two rules with the same match as the same rule", () => {
    expect(sameMatch(rule, draftRule("ent-1", { ...uber, pattern: " uber ", name: "Other name", target_category: "Meals" }))).toBe(true);
    expect(sameMatch(rule, draftRule("ent-1", { ...uber, direction: "any" }))).toBe(false);
    expect(sameMatch(rule, draftRule("ent-1", { ...uber, account_id: "acct-card" }))).toBe(false);
  });

  it("counts agreeing, undecided and conflicting past lines", () => {
    const history = [
      line({ id: "a", decided_category: "Ground Transportation", category_source: "hold" }),
      line({ id: "b", decided_category: null, period: "2026-10", posted_date: "2026-10-14" }),
      line({ id: "c", decided_category: "Meals", category_source: "qbo", source_ref: "row 44" }),
      line({ id: "d", description: "ADOBE CREATIVE CLOUD", decided_category: "Software & Subscriptions" }),
      line({ id: "e", amount_cents: -21235, decided_category: "Meals" }),
    ];
    const result = runBacktest(rule, history);
    expect(result.matched).toBe(3);
    expect(result.agreeing).toBe(1);
    expect(result.undecided).toBe(1);
    expect(result.conflict_count).toBe(1);
    expect(result.conflicts.map((c) => c.id)).toEqual(["c"]);
    expect(result.range).toEqual({ count: 5, first: "2026-10", last: "2026-11" });
  });
});
