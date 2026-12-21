import "server-only";

import {
  cleanRuleInput,
  draftRule,
  isPlaceholderCategory,
  ruleBlockers,
  ruleMatchesLine,
  runBacktest,
  sameMatch,
  SPLIT_CATEGORY,
  suggestPattern,
  type BacktestView,
  type HistoryLine,
  type RuleInput,
} from "@/app/(app)/rules/rule-logic";
import { audit } from "@/lib/audit";
import type { SessionUser } from "@/lib/auth";
import type { Store } from "@/lib/db";
import type { Account, CoaAccount, Entity, HoldItem, ID, ISODate, QboTransaction, StandingRule } from "@/lib/db/types";
import { classifyLine, type Classification } from "@/lib/engine/classify";
import { parseMemo, suggestRules } from "@/lib/engine/rules";
import { formatDateUS, periodLabel, periodOf, plural } from "@/lib/format";

import { clientSiblings } from "./close";

const DECIDED: HoldItem["status"][] = ["approved", "batched", "posted"];

// ---------------------------------------------------------------- history for backtests

/** A booked category counts as a decision. Blank and catch-all accounts do not. A split does (it is not one category). */
function isDecision(category: string | null | undefined): category is string {
  if (!category) return false;
  return category === SPLIT_CATEGORY || !isPlaceholderCategory(category);
}

/**
 * Every past line of one entity that a rule can be tested against: its statement
 * lines, each with the category it ended up in. The CPA's hold decision wins;
 * otherwise the category on the QBO line the statement line was matched to.
 * Lines with neither are undecided: those are what a new rule would classify.
 *
 * One entity only. A rule is never tested against, or applied to, another entity.
 */
export async function loadRuleHistory(store: Store, entityId: ID): Promise<HistoryLine[]> {
  const [lines, holds, matches, txns] = await Promise.all([
    store.list("statement_lines", { where: { entity_id: entityId } }),
    store.list("hold_items", { where: { entity_id: entityId } }),
    store.list("reconciliation_matches", { where: { entity_id: entityId } }),
    store.list("qbo_transactions", { where: { entity_id: entityId } }),
  ]);

  const holdByLine = new Map<ID, HoldItem>();
  for (const h of holds) if (h.statement_line_id) holdByLine.set(h.statement_line_id, h);
  const txnById = new Map(txns.map((t) => [t.id, t]));
  const txnByLine = new Map<ID, QboTransaction>();
  for (const m of matches) {
    if (!m.statement_line_id || !m.qbo_transaction_id) continue;
    const t = txnById.get(m.qbo_transaction_id);
    if (t && !t.is_voided) txnByLine.set(m.statement_line_id, t);
  }

  const fromHold = (h: HoldItem | null): Pick<HistoryLine, "decided_category" | "category_source" | "source_ref"> | null =>
    h && DECIDED.includes(h.status) && isDecision(h.decided_category)
      ? { decided_category: h.decided_category, category_source: "hold", source_ref: `Hold approved by ${h.decided_by ?? "the CPA"}` }
      : null;

  const out: HistoryLine[] = [];
  const lineIds = new Set<ID>();
  for (const l of lines) {
    lineIds.add(l.id);
    const hold = holdByLine.get(l.id) ?? null;
    const txn = txnByLine.get(l.id) ?? null;
    const decided =
      fromHold(hold) ??
      (txn && isDecision(txn.category)
        ? { decided_category: txn.category, category_source: "qbo" as const, source_ref: `QBO ${txn.row_ref}` }
        : { decided_category: null, category_source: null, source_ref: null });
    out.push({
      id: l.id,
      account_id: l.account_id,
      posted_date: l.posted_date,
      period: l.period,
      line_no: l.line_no,
      description: l.description,
      memo: txn?.memo ?? hold?.qbo_memo ?? null,
      amount_cents: l.amount_cents,
      hold_status: hold?.status ?? null,
      ...decided,
    });
  }
  // Holds that are not tied to a parsed statement line still count as history.
  for (const h of holds) {
    if (h.statement_line_id && lineIds.has(h.statement_line_id)) continue;
    out.push({
      id: h.id,
      account_id: h.account_id,
      posted_date: h.txn_date,
      period: h.period,
      line_no: null,
      description: h.bank_description,
      memo: h.qbo_memo,
      amount_cents: h.amount_cents,
      hold_status: h.status,
      ...(fromHold(h) ?? { decided_category: null, category_source: null, source_ref: null }),
    });
  }
  return out.sort((a, b) => b.posted_date.localeCompare(a.posted_date) || (a.line_no ?? 0) - (b.line_no ?? 0));
}

// ---------------------------------------------------------------- keeping open holds in step with the rules

function suggestionPatch(c: Classification): Partial<HoldItem> {
  return {
    suggested_category: c.category,
    suggested_event: c.event,
    suggested_bucket: c.bucket,
    suggested_payee: c.payee,
    suggested_memo: c.memo,
    confidence: c.confidence,
    evidence_type: c.evidence_type,
    citation: c.citation,
    hold_reason: c.hold_reason,
    draft_question: c.draft_question,
    guardrail_flags: c.guardrail_flags,
    group_key: c.group_key,
    matched_rule_id: c.matched_rule_id,
    source: "rules",
    model: null,
  };
}

/**
 * Bring the suggestions on an entity's open holds back in line with its standing
 * rules after a rule is created, edited, deactivated or reactivated.
 *
 * Only suggestions change, and only on holds that are still open: an open hold a
 * rule now matches takes the rule's classification, and an open hold whose rule
 * no longer matches falls back to the deterministic classifier. Nothing is
 * approved here. Every line still waits for the CPA.
 */
export async function resyncOpenHolds(store: Store, entity: Entity): Promise<{ updated: number; newlyMatched: number }> {
  const [accounts, coa, rules, holds, siblings] = await Promise.all([
    store.list("accounts", { where: { entity_id: entity.id } }),
    store.list("coa_accounts", { where: { entity_id: entity.id } }),
    store.list("standing_rules", { where: { entity_id: entity.id, is_active: true } }),
    store.list("hold_items", { where: { entity_id: entity.id, status: "open" } }),
    clientSiblings(store, entity.client_id),
  ]);
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const applied = new Map<ID, { count: number; last: ISODate }>();
  let updated = 0;

  for (const h of holds) {
    const account = accountById.get(h.account_id);
    if (!account) continue;
    const line = {
      id: h.statement_line_id ?? h.id,
      account_id: h.account_id,
      posted_date: h.txn_date,
      amount_cents: h.amount_cents,
      description: h.bank_description,
    };
    const cls = classifyLine(line, { entity, account, rules, coa, siblings });
    const ruleNow = cls.matched_rule_id;
    if (!ruleNow && !h.matched_rule_id) continue; // not a rule-backed suggestion, before or after
    const unchanged =
      ruleNow === h.matched_rule_id &&
      h.suggested_category === cls.category &&
      h.suggested_memo === cls.memo &&
      h.evidence_type === cls.evidence_type;
    if (unchanged) continue;
    await store.update("hold_items", h.id, suggestionPatch(cls));
    updated += 1;
    if (ruleNow && ruleNow !== h.matched_rule_id) {
      const prev = applied.get(ruleNow);
      applied.set(ruleNow, {
        count: (prev?.count ?? 0) + 1,
        last: !prev || h.txn_date > prev.last ? h.txn_date : prev.last,
      });
    }
  }

  let newlyMatched = 0;
  for (const [ruleId, hit] of applied) {
    const rule = rules.find((r) => r.id === ruleId);
    if (!rule) continue;
    newlyMatched += hit.count;
    await store.update("standing_rules", ruleId, {
      times_applied: rule.times_applied + hit.count,
      last_applied_on: !rule.last_applied_on || hit.last > rule.last_applied_on ? hit.last : rule.last_applied_on,
    });
  }
  return { updated, newlyMatched };
}

// ---------------------------------------------------------------- create, edit, toggle

export interface PreparedRule {
  entity: Entity;
  input: RuleInput;
  backtest: BacktestView;
}

async function entityContext(store: Store, entityId: ID): Promise<{ entity: Entity; coa: CoaAccount[]; accounts: Account[] }> {
  const entity = await store.get("entities", entityId);
  if (!entity) throw new Error("That entity could not be found.");
  const [coa, accounts] = await Promise.all([
    store.list("coa_accounts", { where: { entity_id: entity.id, is_active: true } }),
    store.list("accounts", { where: { entity_id: entity.id } }),
  ]);
  return { entity, coa, accounts };
}

/**
 * Check a rule before it is saved, without writing anything: the form rules, a
 * duplicate check against the entity's other rules, and the backtest. A rule
 * that would have matched lines categorized differently is refused unless the
 * CPA confirmed the conflicts.
 */
export async function prepareRule(
  store: Store,
  entityId: ID,
  raw: RuleInput,
  opts: { confirmConflicts?: boolean; exceptRuleId?: ID | null; history?: HistoryLine[] } = {},
): Promise<PreparedRule> {
  const { entity, coa, accounts } = await entityContext(store, entityId);
  if (coa.length === 0) {
    throw new Error(`${entity.short_name} has no chart of accounts yet. Upload the QBO Account List first.`);
  }
  const blockers = ruleBlockers(raw, { coaNames: coa.map((a) => a.name), accountIds: accounts.map((a) => a.id) });
  if (blockers.length > 0) throw new Error(blockers[0].message);
  const input = cleanRuleInput(raw);

  const existing = await store.list("standing_rules", { where: { entity_id: entity.id } });
  const twin = existing.find((r) => r.id !== opts.exceptRuleId && sameMatch(r, input));
  if (twin) {
    throw new Error(
      twin.is_active
        ? `The rule "${twin.name}" already matches exactly these lines. Edit that rule instead.`
        : `The inactive rule "${twin.name}" already matches exactly these lines. Reactivate it instead of adding a duplicate.`,
    );
  }

  const history = opts.history ?? (await loadRuleHistory(store, entity.id));
  const backtest = runBacktest(draftRule(entity.id, input), history);
  if (backtest.conflict_count > 0 && !opts.confirmConflicts) {
    throw new Error(
      `This rule would have matched ${plural(backtest.conflict_count, "past line")} that ${backtest.conflict_count === 1 ? "was" : "were"} categorized differently. Review the conflicts and confirm before saving.`,
    );
  }
  return { entity, input, backtest };
}

function backtestSummary(b: BacktestView) {
  return {
    matched: b.matched,
    agreeing: b.agreeing,
    undecided: b.undecided,
    conflicts: b.conflict_count,
    conflict_line_ids: b.conflicts.map((l) => l.id),
    history_lines: b.range.count,
  };
}

export interface SavedRule {
  rule: StandingRule;
  backtest: BacktestView;
  /** Open holds whose suggestion now comes from this entity's rules. */
  resynced: number;
}

/** Save a rule that `prepareRule` accepted, then bring the entity's open holds in step with it. */
export async function saveNewRule(
  store: Store,
  user: SessionUser,
  prepared: PreparedRule,
  opts: { fromHoldId?: ID | null; source: "manual" | "hold" | "radar"; conflictsConfirmed?: boolean },
): Promise<SavedRule> {
  const { entity, input, backtest } = prepared;
  const [rule] = await store.insert("standing_rules", [
    {
      entity_id: entity.id,
      ...input,
      created_from_hold_id: opts.fromHoldId ?? null,
      created_by: user.name,
    },
  ]);
  await audit(store, user, {
    action: "rule.create",
    subject_type: "standing_rule",
    subject_id: rule.id,
    client_id: entity.client_id,
    entity_id: entity.id,
    summary: `Standing rule "${rule.name}" created for ${entity.short_name}: ${rule.match_type} "${rule.pattern}" to ${rule.target_category}${rule.pre_approved ? " (pre-approved lane)" : ""}`,
    detail: {
      source: opts.source,
      rule: input,
      created_from_hold_id: opts.fromHoldId ?? null,
      backtest: backtestSummary(backtest),
      conflicts_confirmed: backtest.conflict_count > 0 ? Boolean(opts.conflictsConfirmed) : null,
    },
  });
  const { updated } = await resyncOpenHolds(store, entity);
  return { rule, backtest, resynced: updated };
}

export async function createRule(
  store: Store,
  user: SessionUser,
  entityId: ID,
  input: RuleInput,
  opts: { confirmConflicts?: boolean; source?: "manual" | "radar" } = {},
): Promise<SavedRule> {
  const prepared = await prepareRule(store, entityId, input, { confirmConflicts: opts.confirmConflicts });
  return saveNewRule(store, user, prepared, { source: opts.source ?? "manual", conflictsConfirmed: opts.confirmConflicts });
}

export async function updateRule(
  store: Store,
  user: SessionUser,
  ruleId: ID,
  input: RuleInput,
  opts: { confirmConflicts?: boolean } = {},
): Promise<SavedRule> {
  const before = await store.get("standing_rules", ruleId);
  if (!before) throw new Error("That rule could not be found.");
  const prepared = await prepareRule(store, before.entity_id, input, {
    confirmConflicts: opts.confirmConflicts,
    exceptRuleId: before.id,
  });
  const clean = prepared.input;
  const changed: Record<string, { from: unknown; to: unknown }> = {};
  for (const key of Object.keys(clean) as (keyof RuleInput)[]) {
    if (before[key] !== clean[key]) changed[key] = { from: before[key], to: clean[key] };
  }
  if (Object.keys(changed).length === 0) return { rule: before, backtest: prepared.backtest, resynced: 0 };

  const rule = await store.update("standing_rules", before.id, clean);
  await audit(store, user, {
    action: "rule.update",
    subject_type: "standing_rule",
    subject_id: rule.id,
    client_id: prepared.entity.client_id,
    entity_id: prepared.entity.id,
    summary: `Standing rule "${rule.name}" edited for ${prepared.entity.short_name}: ${Object.keys(changed).join(", ")}`,
    detail: {
      changed,
      backtest: backtestSummary(prepared.backtest),
      conflicts_confirmed: prepared.backtest.conflict_count > 0 ? Boolean(opts.confirmConflicts) : null,
    },
  });
  const { updated } = await resyncOpenHolds(store, prepared.entity);
  return { rule, backtest: prepared.backtest, resynced: updated };
}

/** Deactivate or reactivate a rule. Rules are never deleted: the history of what they classified stays intact. */
export async function setRuleActive(
  store: Store,
  user: SessionUser,
  ruleId: ID,
  active: boolean,
): Promise<{ rule: StandingRule; resynced: number }> {
  const before = await store.get("standing_rules", ruleId);
  if (!before) throw new Error("That rule could not be found.");
  const entity = await store.get("entities", before.entity_id);
  if (!entity) throw new Error("That entity could not be found.");
  if (before.is_active === active) return { rule: before, resynced: 0 };

  if (active) {
    const others = await store.list("standing_rules", { where: { entity_id: entity.id, is_active: true } });
    const twin = others.find((r) => r.id !== before.id && sameMatch(r, before));
    if (twin) throw new Error(`The active rule "${twin.name}" already matches exactly these lines.`);
  }
  const rule = await store.update("standing_rules", before.id, { is_active: active });
  await audit(store, user, {
    action: "rule.toggle",
    subject_type: "standing_rule",
    subject_id: rule.id,
    client_id: entity.client_id,
    entity_id: entity.id,
    summary: `Standing rule "${rule.name}" ${active ? "reactivated" : "deactivated"} for ${entity.short_name}`,
    detail: { is_active: active },
  });
  const { updated } = await resyncOpenHolds(store, entity);
  return { rule, resynced: updated };
}

// ---------------------------------------------------------------- Rule Radar

export interface RadarCard {
  entity_id: ID;
  group_key: string;
  /** Approved lines behind the suggestion. */
  support: number;
  total_cents: number;
  first_date: ISODate;
  last_date: ISODate;
  /** The rule the radar proposes. Nothing exists until the CPA creates it. */
  input: RuleInput;
  backtest: BacktestView;
}

function mostCommon(values: string[]): { value: string; share: number } | null {
  if (values.length === 0) return null;
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  const [value, n] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return { value, share: n / values.length };
}

/** Turn an approved memo detail back into a template when it carries the line's own month or date. */
function templatize(detail: string, hold: HoldItem): string {
  return detail
    .split(periodLabel(periodOf(hold.txn_date), { long: true }))
    .join("{month}")
    .split(periodLabel(periodOf(hold.txn_date)))
    .join("{month}")
    .split(formatDateUS(hold.txn_date))
    .join("{date}");
}

const CHECK_KEY = /^(CHECK|CHK|CK)$/;

/**
 * Rule Radar for one entity: payees the CPA has approved to the same category
 * three or more times with no standing rule covering them, each with a proposed
 * rule and its backtest. Proposals only. A rule exists once the CPA creates it.
 */
export async function loadRadar(
  store: Store,
  entity: Entity,
  rules: StandingRule[],
  history?: HistoryLine[],
): Promise<RadarCard[]> {
  const allHolds = await store.list("hold_items", { where: { entity_id: entity.id, status: DECIDED } });
  // A check number is a different payee every time, and a split is not one category: neither makes a rule.
  const holds = allHolds.filter(
    (h) => !CHECK_KEY.test(h.group_key) && h.decided_category !== SPLIT_CATEGORY && !h.decided_splits?.length,
  );
  const suggestions = suggestRules(holds, rules);
  if (suggestions.length === 0) return [];

  const coa = await store.list("coa_accounts", { where: { entity_id: entity.id, is_active: true } });
  const coaNames = new Set(coa.map((a) => a.name));
  const lines = history ?? (await loadRuleHistory(store, entity.id));
  const holdById = new Map(holds.map((h) => [h.id, h]));
  const out: RadarCard[] = [];

  for (const s of suggestions) {
    const support = s.hold_ids.map((id) => holdById.get(id)).filter((h): h is HoldItem => Boolean(h));
    if (support.length === 0 || !coaNames.has(s.target_category) || isPlaceholderCategory(s.target_category)) continue;

    const { pattern, match_type } = suggestPattern(support.map((h) => h.bank_description));
    const details = support
      .map((h) => {
        const d = parseMemo(h.decided_memo)?.detail ?? "";
        return d ? templatize(d, h) : "";
      })
      .filter(Boolean);
    const detail = mostCommon(details);
    const events = new Set(support.map((h) => h.decided_event || "GENERAL"));
    const bucket = mostCommon(support.map((h) => h.decided_bucket ?? "").filter(Boolean));
    const payee = mostCommon(support.map((h) => h.decided_payee ?? "").filter(Boolean));
    const allOut = support.every((h) => h.amount_cents < 0);
    const allIn = support.every((h) => h.amount_cents > 0);

    const input = cleanRuleInput({
      name: payee?.value || s.payee_label || s.group_key,
      pattern,
      match_field: "description",
      match_type,
      direction: allOut ? "outflow" : allIn ? "inflow" : "any",
      amount_min_cents: null,
      amount_max_cents: null,
      account_id: null,
      target_category: s.target_category,
      event: events.size === 1 ? [...events][0] : "GENERAL",
      bucket: bucket?.value ?? s.bucket,
      payee_label: payee?.value ?? s.payee_label,
      detail_template: detail && detail.share > 0.5 ? detail.value : "{month}",
      pre_approved: false,
    });
    const draft = draftRule(entity.id, input);
    // The proposal has to be saveable and has to match every line it is built on.
    const blockers = ruleBlockers(input, { coaNames, accountIds: [] });
    if (blockers.length > 0) continue;
    const matchesAll = support.every((h) =>
      ruleMatchesLine(draft, { description: h.bank_description, memo: h.qbo_memo, amount_cents: h.amount_cents, account_id: h.account_id }),
    );
    if (!matchesAll || rules.some((r) => sameMatch(r, input))) continue;

    const dates = support.map((h) => h.txn_date).sort();
    out.push({
      entity_id: entity.id,
      group_key: s.group_key,
      support: s.support,
      total_cents: s.total_cents,
      first_date: dates[0],
      last_date: dates[dates.length - 1],
      input,
      backtest: runBacktest(draft, lines),
    });
  }
  return out;
}

/** Create the rule behind one radar card. The proposal is rebuilt on the server, so the browser cannot alter it. */
export async function createRuleFromRadar(
  store: Store,
  user: SessionUser,
  entityId: ID,
  groupKey: string,
  opts: { confirmConflicts?: boolean } = {},
): Promise<SavedRule> {
  const entity = await store.get("entities", entityId);
  if (!entity) throw new Error("That entity could not be found.");
  const rules = await store.list("standing_rules", { where: { entity_id: entity.id } });
  const history = await loadRuleHistory(store, entity.id);
  const cards = await loadRadar(store, entity, rules, history);
  const card = cards.find((c) => c.group_key === groupKey);
  if (!card) throw new Error("That suggestion is no longer current. Refresh the page to see the latest.");
  const prepared = await prepareRule(store, entity.id, card.input, { confirmConflicts: opts.confirmConflicts, history });
  return saveNewRule(store, user, prepared, { source: "radar", conflictsConfirmed: opts.confirmConflicts });
}

// ---------------------------------------------------------------- the rules page

export interface EntityRules {
  rules: StandingRule[];
  radar: RadarCard[];
}

export async function loadEntityRules(store: Store, entity: Entity): Promise<EntityRules> {
  const rules = await store.list("standing_rules", { where: { entity_id: entity.id }, orderBy: "name" });
  // Excluded entities are shown but never swept in: no proposals for them.
  const radar = entity.is_excluded ? [] : await loadRadar(store, entity, rules);
  return { rules, radar };
}
