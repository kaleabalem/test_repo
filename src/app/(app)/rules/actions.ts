"use server";

import { z } from "zod";

import { runAction } from "@/lib/action";
import type { ID } from "@/lib/db/types";
import { plural } from "@/lib/format";
import { createRule, createRuleFromRadar, setRuleActive, updateRule, type SavedRule } from "@/lib/services/rules";

import type { RuleInput } from "./rule-logic";

// Server actions are public endpoints: the shape of every argument is checked
// before it reaches the services, which then check the values.
const idSchema = z.string().min(1).max(100);
const centsSchema = z.number().int().min(0).max(1_000_000_000_000).nullable();
const ruleSchema = z.object({
  name: z.string().max(200),
  pattern: z.string().max(400),
  match_field: z.enum(["description", "memo"]),
  match_type: z.enum(["contains", "starts_with", "exact", "regex"]),
  direction: z.enum(["any", "inflow", "outflow"]),
  amount_min_cents: centsSchema,
  amount_max_cents: centsSchema,
  account_id: idSchema.nullable(),
  target_category: z.string().max(200),
  event: z.string().max(120),
  bucket: z.string().max(120),
  payee_label: z.string().max(200),
  detail_template: z.string().max(300),
  pre_approved: z.boolean(),
});

function read<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error("That request could not be read. Refresh the page and try again.");
  return parsed.data;
}

function savedMessage(verb: string, saved: SavedRule): string {
  const hint =
    saved.resynced > 0
      ? ` ${plural(saved.resynced, "open line")} in the Hold Queue now ${saved.resynced === 1 ? "carries" : "carry"} an updated suggestion. Nothing was approved.`
      : "";
  return `Standing rule "${saved.rule.name}" ${verb}.${hint}`;
}

/** Create a standing rule for one entity. The backtest runs again on the server before anything is saved. */
export async function createRuleAction(entityId: ID, input: RuleInput, confirmConflicts: boolean) {
  return runAction(async ({ user, store }) => {
    const saved = await createRule(store, user, read(idSchema, entityId), read(ruleSchema, input), {
      confirmConflicts: confirmConflicts === true,
    });
    return { message: savedMessage("created", saved), data: { rule_id: saved.rule.id } };
  });
}

export async function updateRuleAction(ruleId: ID, input: RuleInput, confirmConflicts: boolean) {
  return runAction(async ({ user, store }) => {
    const saved = await updateRule(store, user, read(idSchema, ruleId), read(ruleSchema, input), {
      confirmConflicts: confirmConflicts === true,
    });
    return { message: savedMessage("saved", saved), data: { rule_id: saved.rule.id } };
  });
}

/** Deactivate or reactivate a rule. Rules are never deleted. */
export async function toggleRuleAction(ruleId: ID, active: boolean) {
  return runAction(async ({ user, store }) => {
    const { rule, resynced } = await setRuleActive(store, user, read(idSchema, ruleId), active === true);
    const hint = resynced > 0 ? ` ${plural(resynced, "open line")} in the Hold Queue updated. Nothing was approved.` : "";
    return { message: `Standing rule "${rule.name}" ${rule.is_active ? "reactivated" : "deactivated"}.${hint}` };
  });
}

/** Create the rule behind one Rule Radar card. The proposal is rebuilt on the server from the approved holds. */
export async function createRuleFromRadarAction(entityId: ID, groupKey: string, confirmConflicts: boolean) {
  return runAction(async ({ user, store }) => {
    const saved = await createRuleFromRadar(store, user, read(idSchema, entityId), read(z.string().min(1).max(300), groupKey), {
      confirmConflicts: confirmConflicts === true,
    });
    return { message: savedMessage("created", saved), data: { rule_id: saved.rule.id } };
  });
}
