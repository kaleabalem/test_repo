/**
 * Server-side guards of the Hold Queue and Standing Rules services, run against a
 * fresh in-memory copy of the demo seed (nothing is written to disk). These are the
 * checks that must hold even when a form is bypassed.
 */
import { beforeEach, describe, expect, it } from "vitest";

import type { SessionUser } from "@/lib/auth";
import { MemoryStore } from "@/lib/db/memory-store";
import type { HoldItem, ID } from "@/lib/db/types";
import { isStructuredMemo, UNCLASSIFIED } from "@/lib/engine/rules";
import { buildDemoDataset } from "@/lib/seed/demo";
import { approveHold, approveHoldGroup, approveLane, dismissHold, reopenHold, routeHolds, type ApproveHoldInput } from "@/lib/services/holds";
import { createRule, setRuleActive } from "@/lib/services/rules";

import { isPlaceholderCategory, type RuleInput } from "../rules/rule-logic";
import { SPLIT_CATEGORY } from "./hold-logic";

const user: SessionUser = { id: "u-test", email: "cpa@example.com", name: "Test CPA", role: "principal" };

let store: MemoryStore;
let open: HoldItem[];

beforeEach(async () => {
  store = new MemoryStore(buildDemoDataset());
  open = await store.list("hold_items", { where: { status: "open" } });
});

async function realCategory(entityId: ID, not?: string | null): Promise<string> {
  const coa = await store.list("coa_accounts", { where: { entity_id: entityId, is_active: true } });
  const pick = coa.find((a) => !isPlaceholderCategory(a.name) && a.name !== not);
  if (!pick) throw new Error("the seed has no usable category for this entity");
  return pick.name;
}

function input(hold: HoldItem, category: string, over: Partial<ApproveHoldInput> = {}): ApproveHoldInput {
  return {
    hold_id: hold.id,
    classification: { category, event: "", bucket: "admin", payee: "Test Payee", detail: "Test detail" },
    splits: null,
    basis: { kind: "", note: "" },
    flags_confirmed: false,
    rule: null,
    ...over,
  };
}

const auditOf = (action: string) => store.list("audit_logs", { where: { action } });
const reload = async (id: ID) => (await store.get("hold_items", id))!;

describe("approveHold", () => {
  it("never approves Unclassified / Hold, and writes nothing", async () => {
    const hold = open.find((h) => h.evidence_type === "none")!;
    expect(hold).toBeDefined();
    const before = (await auditOf("hold.approve")).length;
    await expect(approveHold(store, user, input(hold, UNCLASSIFIED, { basis: { kind: "cpa_judgment", note: "Known vendor" } }))).rejects.toThrow(
      /can never be approved/,
    );
    expect(await reload(hold.id)).toEqual(hold);
    expect((await auditOf("hold.approve")).length).toBe(before);
  });

  it("needs the stated basis for a payee-only line, and keeps the confidence as it was", async () => {
    const hold = open.find((h) => h.evidence_type === "payee_only" && h.guardrail_flags.length === 0)!;
    expect(hold).toBeDefined();
    const category = await realCategory(hold.entity_id);
    await expect(approveHold(store, user, input(hold, category))).rejects.toThrow(/State the basis/);
    expect((await reload(hold.id)).status).toBe("open");

    await approveHold(store, user, input(hold, category, { basis: { kind: "cpa_judgment", note: "Recurring charge, seen on prior statements" } }));
    const after = await reload(hold.id);
    expect(after.status).toBe("approved");
    expect(after.decided_category).toBe(category);
    expect(after.decided_by).toBe("Test CPA");
    expect(after.decided_at).toBeTruthy();
    expect(isStructuredMemo(after.decided_memo)).toBe(true);
    expect(after.decided_memo).toContain(`|| ${hold.bank_description}`);
    expect(after.citation).toBe("CPA judgment: Recurring charge, seen on prior statements");
    // The approval does not turn a guess into a supported suggestion.
    expect(after.evidence_type).toBe("payee_only");
    expect(after.confidence).toBe(hold.confidence);
    expect(after.confidence).not.toBe("high");

    const log = (await auditOf("hold.approve")).find((a) => a.subject_id === hold.id)!;
    expect(log.actor).toBe("Test CPA");
    expect(log.entity_id).toBe(hold.entity_id);
    expect(log.detail).toMatchObject({ basis: { kind: "cpa_judgment" }, citation_before: hold.citation, evidence_type: "payee_only" });
  });

  it("needs the confirmation for guardrail flags", async () => {
    const hold = open.find((h) => h.guardrail_flags.length > 0 && h.evidence_type !== "none" && h.evidence_type !== "payee_only")
      ?? open.find((h) => h.guardrail_flags.length > 0)!;
    expect(hold).toBeDefined();
    const category = await realCategory(hold.entity_id);
    const basis = { kind: "client_confirmed" as const, note: "Confirmed by email" };
    await expect(approveHold(store, user, input(hold, category, { basis }))).rejects.toThrow(/guardrail flags/);
    await approveHold(store, user, input(hold, category, { basis, flags_confirmed: true }));
    expect((await reload(hold.id)).status).toBe("approved");
  });

  it("refuses a split that does not add up to the line, to the cent", async () => {
    const hold = open.find((h) => h.guardrail_flags.length === 0 && Math.abs(h.amount_cents) > 1000)!;
    expect(hold).toBeDefined();
    const a = await realCategory(hold.entity_id);
    const b = await realCategory(hold.entity_id, a);
    const abs = Math.abs(hold.amount_cents);
    const basis = { kind: "document" as const, note: "Receipt on file" };
    const rows = (second: number) => [
      { category: a, amount_cents: 1000, memo: "" },
      { category: b, amount_cents: second, memo: "Second part" },
    ];
    await expect(approveHold(store, user, input(hold, a, { basis, splits: rows(abs - 1000 - 1) }))).rejects.toThrow(/\$0\.01 still to assign/);
    expect((await reload(hold.id)).status).toBe("open");

    await approveHold(store, user, input(hold, a, { basis, splits: rows(abs - 1000) }));
    const after = await reload(hold.id);
    expect(after.decided_category).toBe(SPLIT_CATEGORY);
    expect(after.decided_splits).toHaveLength(2);
    expect(after.decided_splits!.reduce((s, r) => s + r.amount_cents, 0)).toBe(hold.amount_cents);
  });

  it("refuses a rule whose pattern would not match the line it is saved from", async () => {
    const hold = open.find((h) => h.evidence_type === "payee_only" && h.guardrail_flags.length === 0)!;
    const category = await realCategory(hold.entity_id);
    const rulesBefore = (await store.list("standing_rules", {})).length;
    await expect(
      approveHold(
        store,
        user,
        input(hold, category, {
          basis: { kind: "cpa_judgment", note: "Recurring charge" },
          rule: {
            name: "Wrong pattern",
            pattern: "ZZZ NO SUCH PAYEE",
            match_type: "contains",
            direction: "any",
            amount_min_cents: null,
            amount_max_cents: null,
            this_account_only: false,
            pre_approved: false,
            detail_template: "",
            confirm_conflicts: true,
          },
        }),
      ),
    ).rejects.toThrow(/does not match this line/);
    // Checked before anything is written: no approval, no rule.
    expect((await reload(hold.id)).status).toBe("open");
    expect((await store.list("standing_rules", {})).length).toBe(rulesBefore);
  });
});

describe("entity separation", () => {
  it("never approves or routes lines of two entities together", async () => {
    const first = open[0];
    const other = open.find((h) => h.entity_id !== first.entity_id)!;
    expect(other).toBeDefined();
    const category = await realCategory(first.entity_id);
    await expect(
      approveHoldGroup(store, user, {
        hold_ids: [first.id, other.id],
        classification: { category, event: "", bucket: "admin", payee: "Test", detail: "Test" },
        basis: { kind: "cpa_judgment", note: "Test" },
        flags_confirmed: true,
      }),
    ).rejects.toThrow(/different entities/);
    await expect(
      routeHolds(store, user, { hold_ids: [first.id, other.id], audience: "client", question_text: "What was this for?", category: "other", internal_context: null }),
    ).rejects.toThrow(/different entities/);
    await expect(approveLane(store, user, [first.id, other.id])).rejects.toThrow(/different entities/);
    expect((await reload(first.id)).status).toBe("open");
    expect((await reload(other.id)).status).toBe("open");
  });

  it("keeps a rule inside its entity", async () => {
    const entities = await store.list("entities", {});
    const target = open.find((h) => h.evidence_type === "payee_only")!;
    const elsewhere = entities.find((e) => e.id !== target.entity_id && !e.is_excluded)!;
    expect(elsewhere).toBeDefined();
    const foreignAccount = target.account_id;
    const rule: RuleInput = {
      name: "Cross-entity test",
      pattern: target.bank_description,
      match_field: "description",
      match_type: "contains",
      direction: "any",
      amount_min_cents: null,
      amount_max_cents: null,
      account_id: null,
      target_category: await realCategory(elsewhere.id),
      event: "GENERAL",
      bucket: "TEST",
      payee_label: "Test",
      detail_template: "{month}",
      pre_approved: true,
    };
    // An account of another entity cannot scope the rule.
    await expect(createRule(store, user, elsewhere.id, { ...rule, account_id: foreignAccount }, { confirmConflicts: true })).rejects.toThrow(
      /does not belong to this entity/,
    );
    // The rule is saved for `elsewhere` only: the matching line of the other entity is not touched.
    const saved = await createRule(store, user, elsewhere.id, rule, { confirmConflicts: true });
    expect(saved.rule.entity_id).toBe(elsewhere.id);
    expect(await reload(target.id)).toEqual(target);
    expect((await auditOf("rule.create")).some((a) => a.subject_id === saved.rule.id && a.entity_id === elsewhere.id)).toBe(true);

    const toggled = await setRuleActive(store, user, saved.rule.id, false);
    expect(toggled.rule.is_active).toBe(false);
    expect((await auditOf("rule.toggle")).length).toBeGreaterThan(0);
    expect((await store.list("standing_rules", { where: { id: saved.rule.id } })).length).toBe(1);
  });
});

describe("questions, dismiss and reopen", () => {
  it("routes to an internal question that is never marked as sent", async () => {
    const hold = open[0];
    const { question } = await routeHolds(store, user, {
      hold_ids: [hold.id],
      audience: "internal",
      question_text: "Which entity should carry this?",
      category: "other",
      internal_context: "CPA note",
    });
    expect(question.audience).toBe("internal");
    expect(question.first_sent_at).toBeNull();
    expect(question.times_sent).toBe(0);
    expect(question.hold_item_ids).toEqual([hold.id]);
    expect(question.entity_id).toBe(hold.entity_id);
    expect((await reload(hold.id)).status).toBe("internal_question");
    expect((await auditOf("hold.route_internal")).some((a) => a.subject_id === hold.id)).toBe(true);
    // A routed line cannot be routed a second time.
    await expect(
      routeHolds(store, user, { hold_ids: [hold.id], audience: "client", question_text: "Again?", category: "other", internal_context: null }),
    ).rejects.toThrow(/no longer open/);
  });

  it("dismisses only with a reason, keeps the row, and reopen restores the earlier source", async () => {
    const hold = open.find((h) => h.citation)!;
    expect(hold).toBeDefined();
    const count = (await store.list("hold_items", {})).length;
    await expect(dismissHold(store, user, hold.id, "  ")).rejects.toThrow(/Say why/);
    await dismissHold(store, user, hold.id, "Recorded by the bank feed already");
    const dismissed = await reload(hold.id);
    expect(dismissed.status).toBe("dismissed");
    expect(dismissed.citation).toBe("No entry needed: Recorded by the bank feed already");
    expect((await store.list("hold_items", {})).length).toBe(count);

    await reopenHold(store, user, hold.id);
    const reopened = await reload(hold.id);
    expect(reopened.status).toBe("open");
    expect(reopened.citation).toBe(hold.citation);
    expect(reopened.decided_by).toBeNull();
    expect(reopened.decided_category).toBeNull();
    const log = (await auditOf("hold.reopen")).find((a) => a.subject_id === hold.id)!;
    expect(log.detail).toMatchObject({ previous_status: "dismissed" });
  });

  it("does not reopen a line that is batched or posted", async () => {
    const hold = open[0];
    const category = await realCategory(hold.entity_id);
    const decided = { decided_category: category, decided_memo: "GENERAL | X | Y | Z || bank", decided_by: "Test CPA", decided_at: new Date().toISOString() };
    await store.update("hold_items", hold.id, { ...decided, status: "posted" });
    await expect(reopenHold(store, user, hold.id)).rejects.toThrow(/already posted/);
    await store.update("hold_items", hold.id, { ...decided, status: "batched" });
    await expect(reopenHold(store, user, hold.id)).rejects.toThrow(/batch/);
    expect((await reload(hold.id)).status).toBe("batched");
  });
});
