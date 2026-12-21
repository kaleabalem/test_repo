import { describe, expect, it } from "vitest";

import { classifyLine, enforceGuardrails, inPreApprovedLane, type Classification } from "../classify";
import { backtestRule, buildMemo, findRule, normalizePayee, parseMemo, suggestRules, LOW_CONFIDENCE_LABEL, UNCLASSIFIED } from "../rules";
import { hasEmDash } from "@/lib/format";
import { withDefaults } from "@/lib/db/defaults";
import { account, coa, entity, line, rule } from "./fixtures";

const ctx = (rules = [rule("ADOBE", "Software & Subscriptions", { pre_approved: true })]) => ({ entity, account, rules, coa });

describe("structured memo", () => {
  it("builds and parses EVENT | BUCKET | PAYEE | DETAIL || bank text", () => {
    const memo = buildMemo({ event: "CHICAGO 10/30", bucket: "TRAVEL", payee: "Delta", detail: "LAX to ORD", bankText: "DELTA AIR 006|234" });
    expect(memo).toBe("CHICAGO 10/30 | TRAVEL | Delta | LAX to ORD || DELTA AIR 006/234");
    expect(parseMemo(memo)).toEqual({ event: "CHICAGO 10/30", bucket: "TRAVEL", payee: "Delta", detail: "LAX to ORD", bankText: "DELTA AIR 006/234" });
    expect(parseMemo("free text")).toBeNull();
  });

  it("normalizes payees so repeat charges group together", () => {
    expect(normalizePayee("SQ *LOW TIDE COFFEE ROASTERS")).toBe("LOW TIDE COFFEE");
    expect(normalizePayee("CHECKCARD 1104 SWEETWATER SOUND 800-222-4700 IN")).toBe("SWEETWATER SOUND");
    expect(normalizePayee("POS PURCHASE DELTA AIR LINES 0062341234567 ATLANTA GA")).toBe("DELTA AIR LINES");
  });
});

describe("classifyLine: no guessing", () => {
  it("standing rule match is high confidence and cites the rule", () => {
    const c = classifyLine(line("2026-11-11", -54.99, "ADOBE *CREATIVE CLOUD 408-536-6000 CA"), ctx());
    expect(c.confidence).toBe("high");
    expect(c.evidence_type).toBe("standing_rule");
    expect(c.category).toBe("Software & Subscriptions");
    expect(c.citation).toContain("Standing rule");
    expect(c.lane).toBe("pre_approved");
    expect(c.memo).toMatch(/^GENERAL \| TEST \| ADOBE \| Nov 2026 \|\| ADOBE/);
  });

  it("payee name alone is tagged Low Confidence (Payee Only), never high", () => {
    const c = classifyLine(line("2026-11-26", -412.67, "DELTA AIR LINES 0062341234567 ATLANTA GA"), ctx());
    expect(c.evidence_type).toBe("payee_only");
    expect(c.confidence).toBe("low");
    expect(c.citation).toContain(LOW_CONFIDENCE_LABEL);
    expect(c.lane).toBe("hold");
  });

  it("no support routes to Unclassified / Hold with a drafted one-line question", () => {
    const c = classifyLine(line("2026-11-25", -640, "WIRE OUT QUIET HARBOR LTD"), ctx());
    expect(c.category).toBe(UNCLASSIFIED);
    expect(c.evidence_type).toBe("none");
    expect(c.confidence).toBe("low");
    expect(c.draft_question).toMatch(/\$640\.00/);
    expect(c.draft_question).not.toMatch(/\n/);
    expect(hasEmDash(c.draft_question!)).toBe(false);
    expect(c.question_audience).toBe("client");
  });

  it("stops unknown payees at or above the entity threshold", () => {
    const c = classifyLine(line("2026-11-25", -32_500, "WIRE OUT MERIDIAN STAGECRAFT LTD"), ctx());
    expect(c.guardrail_flags).toContain("over_stop_threshold");
    expect(c.category).toBe(UNCLASSIFIED);
  });

  it("routes label advances to a balance sheet liability, held for the CPA", () => {
    const c = classifyLine(line("2026-11-25", 18_000, "WIRE IN BLUE HERON RECORDS ADVANCE"), ctx());
    expect(c.category).toBe("Label Advances (Recoupable)");
    expect(c.guardrail_flags).toContain("label_advance");
    expect(c.confidence).toBe("low");
    expect(c.question_audience).toBe("internal");
  });

  it("flags cross-entity transfers for pairing instead of netting", () => {
    const c = classifyLine(line("2026-11-24", -2400, "ONLINE TRANSFER TO CHK ...1476 VANCE TOURING"), {
      ...ctx(),
      siblings: [
        { account_id: "a9", entity_id: "e2", entity_short_name: "MV Touring", account_name: "Main Checking", account_mask: "1476", account_type: "checking", qbo_account_name: "Main Checking (1476)" },
      ],
    });
    expect(c.guardrail_flags).toContain("possible_intercompany");
    expect(c.category).toBe("Due from MV Touring");
    expect(c.hold_reason).toContain("Never net entities");
  });

  it("does not default personal activity to Owner Draws when the entity books by merchant", () => {
    const c = classifyLine(line("2026-11-24", -1250, "VENMO PAYMENT 1029384756 J HALVORSEN"), ctx());
    expect(c.category).toBe(UNCLASSIFIED);
    expect(c.guardrail_flags).toContain("personal");
    expect(c.question_category).toBe("personal_owner");
  });
});

describe("enforceGuardrails on model output", () => {
  const l = line("2026-11-12", -900, "QUIET HARBOR LTD");
  const proposal = (over: Partial<Classification>): Classification => ({
    category: "Airfare",
    event: "GENERAL",
    bucket: "TRAVEL",
    payee: "Quiet Harbor",
    memo: "GENERAL | TRAVEL | Quiet Harbor | Flights \u2014 November || QUIET HARBOR LTD",
    confidence: "high",
    evidence_type: "payee_only",
    citation: "payee name",
    hold_reason: null,
    draft_question: null,
    guardrail_flags: [],
    matched_rule_id: null,
    group_key: "QUIET HARBOR",
    lane: "pre_approved",
    question_audience: null,
    question_category: null,
    ...over,
  });

  it("downgrades payee-only confidence, strips em dashes and never grants the pre-approved lane", () => {
    const out = enforceGuardrails(proposal({}), l, ctx());
    expect(out.confidence).toBe("medium");
    expect(hasEmDash(out.memo)).toBe(false);
    expect(out.lane).toBe("hold");
    expect(out.hold_reason).toContain(LOW_CONFIDENCE_LABEL);
  });

  it("rejects categories that are not in the chart of accounts", () => {
    const out = enforceGuardrails(proposal({ category: "Made Up Account", evidence_type: "document", citation: "inv.pdf" }), l, ctx());
    expect(out.category).toBe(UNCLASSIFIED);
    expect(out.confidence).toBe("low");
    expect(out.draft_question).toBeTruthy();
  });

  it("treats evidence without a citation as no evidence", () => {
    const out = enforceGuardrails(proposal({ evidence_type: "document", citation: null }), l, ctx());
    expect(out.evidence_type).toBe("none");
    expect(out.category).toBe(UNCLASSIFIED);
  });
});

describe("standing rules", () => {
  it("prefers the most specific rule", () => {
    const general = rule("UBER", "Ground Transportation");
    const capped = rule("UBER", "Meals", { amount_max_cents: 2_000 });
    expect(findRule([general, capped], { description: "UBER *EATS", amount_cents: -1_500, account_id: "a1" })?.id).toBe(capped.id);
    expect(findRule([general, capped], { description: "UBER *TRIP", amount_cents: -9_000, account_id: "a1" })?.id).toBe(general.id);
  });

  it("backtests a draft rule against history and surfaces conflicts", () => {
    const r = rule("LOW TIDE", "Meals");
    const hist = (id: string, desc: string, decided: string | null) => ({ id, posted_date: "2026-11-02", description: desc, amount_cents: -5_000, account_id: "a1", decided_category: decided });
    const result = backtestRule(r, [hist("1", "SQ *LOW TIDE COFFEE", "Meals"), hist("2", "SQ *LOW TIDE COFFEE", "Office Supplies"), hist("3", "SQ *LOW TIDE COFFEE", null), hist("4", "OTHER", "Meals")]);
    expect(result.matched).toBe(3);
    expect(result.agreeing).toBe(1);
    expect(result.conflicts).toHaveLength(1);
    expect(result.undecided).toBe(1);
  });

  it("suggests a rule only after three consistent approvals with no rule covering them", () => {
    const hold = (id: string, category: string) =>
      withDefaults("hold_items", {
        id,
        entity_id: "e1",
        account_id: "a1",
        period: "2026-11",
        txn_date: "2026-11-12",
        amount_cents: -5_000,
        bank_description: "SQ *LOW TIDE COFFEE ROASTERS",
        group_key: "LOW TIDE COFFEE",
        status: "approved",
        decided_category: category,
        decided_by: "cpa",
      });
    expect(suggestRules([hold("1", "Meals"), hold("2", "Meals")], [])).toHaveLength(0);
    const three = [hold("1", "Meals"), hold("2", "Meals"), hold("3", "Meals")];
    expect(suggestRules(three, [])[0]).toMatchObject({ group_key: "LOW TIDE COFFEE", target_category: "Meals", support: 3 });
    expect(suggestRules([...three, hold("4", "Office Supplies")], [])).toHaveLength(0);
    expect(suggestRules(three, [rule("LOW TIDE", "Meals")])).toHaveLength(0);
  });

  it("keeps the pre-approved lane behind the entity's dollar limit", () => {
    const r = rule("ADOBE", "Software & Subscriptions", { pre_approved: true });
    const map = new Map([[r.id, r]]);
    expect(inPreApprovedLane({ matched_rule_id: r.id, amount_cents: -5_499, evidence_type: "standing_rule" }, map, entity)).toBe(true);
    expect(inPreApprovedLane({ matched_rule_id: r.id, amount_cents: -50_000, evidence_type: "standing_rule" }, map, entity)).toBe(false);
    expect(inPreApprovedLane({ matched_rule_id: null, amount_cents: -100, evidence_type: "payee_only" }, map, entity)).toBe(false);
  });
});
