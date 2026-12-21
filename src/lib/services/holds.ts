import "server-only";

import {
  approvalBlockers,
  basisCitation,
  claudeEligible,
  cleanClassification,
  memoFor,
  needsBasis,
  PENDING_STATUSES,
  SETTLED_STATUSES,
  SPLIT_CATEGORY,
  storedSplits,
  type AccountView,
  type ApprovalForm,
  type BasisInput,
  type BasisKind,
  type ClassificationInput,
  type EntityView,
  type HoldView,
  type LinkedQuestion,
  type SplitRowInput,
} from "@/app/(app)/holds/hold-logic";
import { draftRule, isPlaceholderCategory, ruleMatchesLine, type RuleInput } from "@/app/(app)/rules/rule-logic";
import { audit } from "@/lib/audit";
import type { SessionUser } from "@/lib/auth";
import type { Store } from "@/lib/db";
import type {
  Account,
  Client,
  CoaAccount,
  Entity,
  HoldItem,
  ID,
  OpenQuestion,
  Period,
  QuestionCategory,
  StandingRule,
} from "@/lib/db/types";
import { QUESTION_CATEGORIES } from "@/lib/db/types";
import { inPreApprovedLane } from "@/lib/engine/classify";
import { formatUsd, maskAccount, noEmDash, plural } from "@/lib/format";

import { refreshCloseStatus } from "./close";
import { createQuestion } from "./questions";
import { prepareRule, saveNewRule, type PreparedRule } from "./rules";

// ---------------------------------------------------------------- loading the queue

export interface HoldQueueData {
  period: Period;
  holds: HoldView[];
  entities: EntityView[];
  accounts: AccountView[];
}

/**
 * Everything the hold queue shows for a month: each hold with its statement line
 * number, the question it is waiting on and the batch it sits in, plus the chart
 * of accounts of each entity. Excluded entities and accounts are not passed in,
 * so they are never swept into the queue or its totals.
 */
export async function loadHoldQueue(
  store: Store,
  input: { entities: Entity[]; accounts: Account[]; clientById: Map<ID, Client>; period: Period },
): Promise<HoldQueueData> {
  const { entities, accounts, period } = input;
  const entityIds = entities.map((e) => e.id);
  if (entityIds.length === 0) return { period, holds: [], entities: [], accounts: [] };

  const [holds, rules, coa, lines, questions, batches, items, aps, jobs] = await Promise.all([
    store.list("hold_items", { where: { entity_id: entityIds, period } }),
    store.list("standing_rules", { where: { entity_id: entityIds } }),
    store.list("coa_accounts", { where: { entity_id: entityIds, is_active: true }, orderBy: "name" }),
    store.list("statement_lines", { where: { entity_id: entityIds, period } }),
    store.list("open_questions", { where: { entity_id: entityIds } }),
    store.list("qbo_action_batches", { where: { entity_id: entityIds, period } }),
    store.list("qbo_action_items", { where: { entity_id: entityIds } }),
    store.list("account_periods", { where: { entity_id: entityIds, period } }),
    store.list("jobs", { where: { kind: "categorize", entity_id: entityIds, period }, orderBy: "created_at", ascending: false }),
  ]);

  const entityById = new Map(entities.map((e) => [e.id, e]));
  const accountIds = new Set(accounts.map((a) => a.id));
  const ruleById = new Map(rules.map((r) => [r.id, r]));
  const lineNo = new Map(lines.map((l) => [l.id, l.line_no]));
  const batchById = new Map(batches.map((b) => [b.id, b]));
  const batchByHold = new Map<ID, HoldView["batch"]>();
  for (const it of items) {
    const b = batchById.get(it.batch_id);
    if (it.hold_item_id && b) batchByHold.set(it.hold_item_id, { batch_no: b.batch_no, status: b.status });
  }
  const questionsByHold = new Map<ID, LinkedQuestion[]>();
  for (const q of [...questions].sort((a, b) => a.question_no - b.question_no)) {
    if (q.status === "superseded") continue;
    for (const id of q.hold_item_ids) {
      questionsByHold.set(id, [
        ...(questionsByHold.get(id) ?? []),
        {
          id: q.id,
          question_no: q.question_no,
          audience: q.audience,
          status: q.status,
          question_text: q.question_text,
          client_answer: q.client_answer,
          line_count: q.hold_item_ids.length,
        },
      ]);
    }
  }

  const entityOrder = new Map(entities.map((e, i) => [e.id, i]));
  const views: HoldView[] = holds
    .filter((h) => accountIds.has(h.account_id))
    .map((h) => {
      const entity = entityById.get(h.entity_id)!;
      const rule = h.matched_rule_id ? ruleById.get(h.matched_rule_id) : undefined;
      return {
        ...h,
        line_no: h.statement_line_id ? (lineNo.get(h.statement_line_id) ?? null) : null,
        rule_name: rule?.name ?? null,
        in_lane: h.status === "open" && inPreApprovedLane(h, ruleById, entity),
        questions: questionsByHold.get(h.id) ?? [],
        batch: batchByHold.get(h.id) ?? null,
      };
    })
    .sort(
      (a, b) =>
        (entityOrder.get(a.entity_id) ?? 0) - (entityOrder.get(b.entity_id) ?? 0) ||
        a.txn_date.localeCompare(b.txn_date) ||
        a.amount_cents - b.amount_cents ||
        a.id.localeCompare(b.id),
    );

  const uniq = (values: (string | null | undefined)[]) =>
    [...new Set(values.map((v) => (v ?? "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));

  const entityViews: EntityView[] = entities.map((e) => {
    const mine = holds.filter((h) => h.entity_id === e.id);
    const myRules = rules.filter((r) => r.entity_id === e.id);
    return {
      id: e.id,
      client_id: e.client_id,
      client_code: input.clientById.get(e.client_id)?.code ?? "",
      short_name: e.short_name,
      name: e.name,
      stop_threshold_cents: e.posting_rules.stop_threshold_cents,
      auto_lane_under_cents: e.posting_rules.auto_lane_under_cents,
      structured_memo: e.posting_rules.structured_memo,
      coa: coa
        .filter((a) => a.entity_id === e.id)
        .map((a) => ({ name: a.name, account_type: a.account_type, is_balance_sheet: a.is_balance_sheet })),
      events: uniq(["GENERAL", ...myRules.map((r) => r.event), ...mine.map((h) => h.decided_event), ...mine.map((h) => h.suggested_event)]),
      buckets: uniq([...myRules.map((r) => r.bucket), ...mine.map((h) => h.decided_bucket)]),
    };
  });

  const apByAccount = new Map(aps.map((ap) => [ap.account_id, ap]));
  const accountViews: AccountView[] = accounts.map((a) => {
    const job = jobs.find((j) => j.account_id === a.id && j.status !== "done") ?? null;
    return {
      id: a.id,
      entity_id: a.entity_id,
      name: a.name,
      mask: a.account_mask,
      account_type: a.account_type,
      account_period_id: apByAccount.get(a.id)?.id ?? null,
      claude_eligible: holds.filter((h) => h.account_id === a.id && claudeEligible(h)).length,
      job: job ? { id: job.id, status: job.status, total: job.total, done: job.done, error: job.error } : null,
    };
  });

  return { period, holds: views, entities: entityViews, accounts: accountViews };
}

// ---------------------------------------------------------------- shared pieces

interface HoldContext {
  entity: Entity;
  coa: CoaAccount[];
  coaNames: Set<string>;
  accountById: Map<ID, Account>;
}

async function holdContext(store: Store, entityId: ID): Promise<HoldContext> {
  const entity = await store.get("entities", entityId);
  if (!entity) throw new Error("That entity could not be found.");
  if (entity.is_excluded) throw new Error(`${entity.short_name} is excluded and is not closed here.`);
  const [coa, accounts] = await Promise.all([
    store.list("coa_accounts", { where: { entity_id: entity.id, is_active: true } }),
    store.list("accounts", { where: { entity_id: entity.id } }),
  ]);
  if (coa.length === 0) {
    throw new Error(`${entity.short_name} has no chart of accounts yet. Upload the QBO Account List before approving lines.`);
  }
  return { entity, coa, coaNames: new Set(coa.map((a) => a.name)), accountById: new Map(accounts.map((a) => [a.id, a])) };
}

/** Load a set of holds that must all belong to one entity. Entities are never mixed in one action. */
async function loadHolds(store: Store, ids: ID[]): Promise<HoldItem[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) throw new Error("Select at least one held line.");
  const holds = await store.list("hold_items", { where: { id: unique } });
  if (holds.length !== unique.length) throw new Error("Some of those lines could not be found. Refresh the queue and try again.");
  if (new Set(holds.map((h) => h.entity_id)).size !== 1) {
    throw new Error("Those lines belong to different entities. Each entity is handled on its own.");
  }
  const order = new Map(unique.map((id, i) => [id, i]));
  return holds.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
}

const lineLabel = (h: HoldItem) => `${h.txn_date} ${formatUsd(h.amount_cents)} ${h.bank_description}`;

/**
 * A question that was only waiting on lines that are all decided now has nothing
 * left to ask. Close it, so the client is not asked again. Answered questions are
 * left as they are: the answer stays on the record.
 */
async function closeSettledQuestions(store: Store, user: SessionUser, entity: Entity, holdIds: ID[]): Promise<number[]> {
  const touched = new Set(holdIds);
  const questions = await store.list("open_questions", { where: { entity_id: entity.id, status: ["draft", "open"] } });
  const affected = questions.filter((q) => q.hold_item_ids.some((id) => touched.has(id)));
  const closed: number[] = [];
  for (const q of affected) {
    const linked = await store.list("hold_items", { where: { id: q.hold_item_ids } });
    if (linked.length === 0 || !linked.every((h) => SETTLED_STATUSES.includes(h.status))) continue;
    await store.update("open_questions", q.id, { status: "closed" });
    await audit(store, user, {
      action: "question.close",
      subject_type: "open_question",
      subject_id: q.id,
      client_id: entity.client_id,
      entity_id: entity.id,
      summary: `${q.audience === "client" ? "Client" : "Internal CPA"} question #${q.question_no} closed: every line it covers is decided`,
      detail: { hold_item_ids: q.hold_item_ids, previous_status: q.status },
    });
    closed.push(q.question_no);
  }
  return closed;
}

function closedNote(closed: number[]): string {
  if (closed.length === 0) return "";
  return ` Question ${closed.map((n) => `#${n}`).join(", ")} closed, since every line it covers is decided.`;
}

async function refreshPeriods(store: Store, entityId: ID, holds: HoldItem[]): Promise<void> {
  for (const period of new Set(holds.map((h) => h.period))) await refreshCloseStatus(store, entityId, period);
}

// ---------------------------------------------------------------- approve one hold

/** The "Save as Standing Rule" part of the approve form. The rule's target is the classification being approved. */
export interface HoldRuleInput {
  name: string;
  pattern: string;
  match_type: StandingRule["match_type"];
  direction: StandingRule["direction"];
  amount_min_cents: number | null;
  amount_max_cents: number | null;
  /** True limits the rule to the hold's account. False applies it to every account of the entity. */
  this_account_only: boolean;
  pre_approved: boolean;
  /** DETAIL for future lines. Blank uses the detail being approved. */
  detail_template: string;
  confirm_conflicts: boolean;
}

export interface ApproveHoldInput {
  hold_id: ID;
  classification: ClassificationInput;
  splits: SplitRowInput[] | null;
  basis: BasisInput;
  flags_confirmed: boolean;
  rule: HoldRuleInput | null;
}

function decisionPatch(
  hold: HoldItem,
  form: ApprovalForm,
  user: SessionUser,
  now: string,
): Partial<HoldItem> {
  const c = cleanClassification(form.classification);
  const splits = form.splits ? storedSplits(hold, c, form.splits) : null;
  const patch: Partial<HoldItem> = {
    status: "approved",
    decided_category: splits ? SPLIT_CATEGORY : c.category,
    decided_event: c.event,
    decided_bucket: c.bucket,
    decided_payee: c.payee,
    decided_memo: memoFor(hold, c),
    decided_splits: splits,
    decided_by: user.name,
    decided_at: now,
  };
  // No guessing: a payee-only or unsupported suggestion is approved on the CPA's stated basis, which
  // becomes the citation. Confidence and evidence type are left alone: they describe the suggestion.
  if (needsBasis(hold.evidence_type) && form.basis.kind) {
    patch.citation = basisCitation({ kind: form.basis.kind as BasisKind, note: form.basis.note });
  }
  return patch;
}

function basisDetail(hold: HoldItem, basis: BasisInput) {
  return needsBasis(hold.evidence_type) && basis.kind
    ? { kind: basis.kind, note: noEmDash(basis.note).replace(/\s+/g, " ").trim() }
    : null;
}

/**
 * Approve one held line with the CPA's classification. The line is queued for a
 * Claude for Chrome batch; nothing is posted to QBO from here.
 *
 * Everything is checked before anything is written: the approval gate, and, when
 * the CPA also saves a standing rule, the rule and its backtest.
 */
export async function approveHold(
  store: Store,
  user: SessionUser,
  input: ApproveHoldInput,
): Promise<{ message: string; rule_id: ID | null }> {
  const hold = await store.get("hold_items", input.hold_id);
  if (!hold) throw new Error("That held line could not be found.");
  if (!PENDING_STATUSES.includes(hold.status)) {
    throw new Error(`This line is already ${hold.status === "dismissed" ? "dismissed" : "approved"}. Reopen it to change the decision.`);
  }
  const ctx = await holdContext(store, hold.entity_id);
  const form: ApprovalForm = {
    classification: input.classification,
    splits: input.splits,
    basis: input.basis,
    flagsConfirmed: input.flags_confirmed,
  };
  const blockers = approvalBlockers(hold, form, {
    coaNames: ctx.coaNames,
    structuredMemo: ctx.entity.posting_rules.structured_memo,
  });
  if (blockers.length > 0) throw new Error(blockers[0].message);

  let prepared: PreparedRule | null = null;
  if (input.rule) {
    if (input.splits) throw new Error("A standing rule assigns one category. Turn off the split to save a rule.");
    const c = cleanClassification(input.classification);
    const ruleInput: RuleInput = {
      name: input.rule.name,
      pattern: input.rule.pattern,
      match_field: "description",
      match_type: input.rule.match_type,
      direction: input.rule.direction,
      amount_min_cents: input.rule.amount_min_cents,
      amount_max_cents: input.rule.amount_max_cents,
      account_id: input.rule.this_account_only ? hold.account_id : null,
      target_category: c.category,
      event: c.event,
      bucket: c.bucket,
      payee_label: c.payee,
      detail_template: input.rule.detail_template.trim() || c.detail,
      pre_approved: input.rule.pre_approved,
    };
    prepared = await prepareRule(store, hold.entity_id, ruleInput, { confirmConflicts: input.rule.confirm_conflicts });
    const matchesThisLine = ruleMatchesLine(draftRule(hold.entity_id, prepared.input), {
      description: hold.bank_description,
      memo: hold.qbo_memo,
      amount_cents: hold.amount_cents,
      account_id: hold.account_id,
    });
    if (!matchesThisLine) {
      throw new Error("The rule's pattern does not match this line, so it would never have applied to it. Adjust the pattern, direction or amount range.");
    }
  }

  const now = new Date().toISOString();
  const patch = decisionPatch(hold, form, user, now);
  await store.update("hold_items", hold.id, patch);
  await audit(store, user, {
    action: "hold.approve",
    subject_type: "hold_item",
    subject_id: hold.id,
    client_id: ctx.entity.client_id,
    entity_id: ctx.entity.id,
    summary: `Approved ${formatUsd(hold.amount_cents)} ${hold.bank_description} to ${patch.decided_splits ? `a ${patch.decided_splits.length}-way split` : patch.decided_category} (${ctx.entity.short_name})`,
    detail: {
      category: patch.decided_category,
      memo: patch.decided_memo,
      splits: patch.decided_splits,
      suggested_category: hold.suggested_category,
      evidence_type: hold.evidence_type,
      confidence: hold.confidence,
      basis: basisDetail(hold, input.basis),
      citation_before: hold.citation,
      guardrail_flags_confirmed: hold.guardrail_flags.length > 0 ? hold.guardrail_flags : null,
      previous_status: hold.status,
      saved_as_rule: Boolean(prepared),
    },
  });

  let ruleNote = "";
  let ruleId: ID | null = null;
  if (prepared && input.rule) {
    const saved = await saveNewRule(store, user, prepared, {
      fromHoldId: hold.id,
      source: "hold",
      conflictsConfirmed: input.rule.confirm_conflicts,
    });
    ruleId = saved.rule.id;
    ruleNote = ` Standing rule "${saved.rule.name}" saved${saved.resynced > 0 ? ` and suggested on ${plural(saved.resynced, "other open line")}` : ""}.`;
  }
  const closed = await closeSettledQuestions(store, user, ctx.entity, [hold.id]);
  await refreshCloseStatus(store, ctx.entity.id, hold.period);

  return {
    message: `Approved and queued for a Claude for Chrome batch. Nothing was posted to QBO.${ruleNote}${closedNote(closed)}`,
    rule_id: ruleId,
  };
}

// ---------------------------------------------------------------- bulk approvals

export interface ApproveGroupInput {
  hold_ids: ID[];
  classification: ClassificationInput;
  basis: BasisInput;
  flags_confirmed: boolean;
}

/**
 * Approve a group of repetitive charges (same payee key, same entity) with one
 * classification. Every line still gets its own memo with its own bank text.
 * Lines at or above the stop threshold are never part of a bulk approval.
 */
export async function approveHoldGroup(
  store: Store,
  user: SessionUser,
  input: ApproveGroupInput,
): Promise<{ message: string; approved: number }> {
  const holds = await loadHolds(store, input.hold_ids);
  const ctx = await holdContext(store, holds[0].entity_id);
  if (new Set(holds.map((h) => h.group_key)).size !== 1 || !holds[0].group_key) {
    throw new Error("A bulk approval covers one group of repetitive charges at a time.");
  }
  for (const h of holds) {
    if (h.status !== "open") throw new Error(`This line is no longer open: ${lineLabel(h)}. Refresh the queue.`);
    if (h.guardrail_flags.includes("over_stop_threshold")) {
      throw new Error(
        `${lineLabel(h)} is at or above ${ctx.entity.short_name}'s ${formatUsd(ctx.entity.posting_rules.stop_threshold_cents)} stop threshold and has to be approved on its own.`,
      );
    }
  }
  const form: ApprovalForm = {
    classification: input.classification,
    splits: null,
    basis: input.basis,
    flagsConfirmed: input.flags_confirmed,
  };
  for (const h of holds) {
    const blockers = approvalBlockers(h, form, {
      coaNames: ctx.coaNames,
      structuredMemo: ctx.entity.posting_rules.structured_memo,
    });
    if (blockers.length > 0) throw new Error(blockers[0].message);
  }

  const now = new Date().toISOString();
  const memos: Record<ID, string> = {};
  for (const h of holds) {
    const patch = decisionPatch(h, form, user, now);
    memos[h.id] = patch.decided_memo ?? "";
    await store.update("hold_items", h.id, patch);
  }
  const c = cleanClassification(input.classification);
  const total = holds.reduce((s, h) => s + h.amount_cents, 0);
  const flags = [...new Set(holds.flatMap((h) => h.guardrail_flags))];
  await audit(store, user, {
    action: "hold.bulk_approve",
    subject_type: "hold_item",
    subject_id: null,
    client_id: ctx.entity.client_id,
    entity_id: ctx.entity.id,
    summary: `Approved ${plural(holds.length, "line")} of ${holds[0].group_key} to ${c.category}, total ${formatUsd(total)} (${ctx.entity.short_name})`,
    detail: {
      mode: "group",
      group_key: holds[0].group_key,
      hold_ids: holds.map((h) => h.id),
      category: c.category,
      memos,
      total_cents: total,
      basis: holds.some((h) => needsBasis(h.evidence_type)) ? basisDetail({ ...holds[0], evidence_type: "none" }, input.basis) : null,
      guardrail_flags_confirmed: flags.length > 0 ? flags : null,
    },
  });
  const closed = await closeSettledQuestions(store, user, ctx.entity, holds.map((h) => h.id));
  await refreshPeriods(store, ctx.entity.id, holds);
  return {
    approved: holds.length,
    message: `Approved ${plural(holds.length, "line")} and queued them for a Claude for Chrome batch. Nothing was posted to QBO.${closedNote(closed)}`,
  };
}

/**
 * Approve the pre-approved lane: lines matched by a pre-approved standing rule and
 * under the entity's auto-lane limit. This is still the CPA's click. Every line is
 * checked again here, and each is approved with its rule's own classification.
 */
export async function approveLane(
  store: Store,
  user: SessionUser,
  holdIds: ID[],
): Promise<{ message: string; approved: number }> {
  const holds = await loadHolds(store, holdIds);
  const ctx = await holdContext(store, holds[0].entity_id);
  const rules = await store.list("standing_rules", { where: { entity_id: ctx.entity.id } });
  const ruleById = new Map(rules.map((r) => [r.id, r]));

  for (const h of holds) {
    if (h.status !== "open") throw new Error(`This line is no longer open: ${lineLabel(h)}. Refresh the queue.`);
    if (!inPreApprovedLane(h, ruleById, ctx.entity) || h.guardrail_flags.length > 0) {
      throw new Error(`${lineLabel(h)} is not in the pre-approved lane any more. Review it on its own.`);
    }
    const category = h.suggested_category ?? "";
    if (!category || isPlaceholderCategory(category) || !ctx.coaNames.has(category) || !h.suggested_memo) {
      throw new Error(`${lineLabel(h)} has no usable category from its rule. Review it on its own.`);
    }
  }

  const now = new Date().toISOString();
  for (const h of holds) {
    await store.update("hold_items", h.id, {
      status: "approved",
      decided_category: h.suggested_category,
      decided_event: h.suggested_event ?? "GENERAL",
      decided_bucket: h.suggested_bucket ?? "",
      decided_payee: h.suggested_payee ?? "",
      decided_memo: h.suggested_memo,
      decided_splits: null,
      decided_by: user.name,
      decided_at: now,
    });
  }
  const total = holds.reduce((s, h) => s + h.amount_cents, 0);
  await audit(store, user, {
    action: "hold.bulk_approve",
    subject_type: "hold_item",
    subject_id: null,
    client_id: ctx.entity.client_id,
    entity_id: ctx.entity.id,
    summary: `Approved ${plural(holds.length, "pre-approved lane line")}, total ${formatUsd(total)} (${ctx.entity.short_name})`,
    detail: {
      mode: "pre_approved_lane",
      hold_ids: holds.map((h) => h.id),
      rule_ids: [...new Set(holds.map((h) => h.matched_rule_id))],
      total_cents: total,
    },
  });
  const closed = await closeSettledQuestions(store, user, ctx.entity, holds.map((h) => h.id));
  await refreshPeriods(store, ctx.entity.id, holds);
  return {
    approved: holds.length,
    message: `Approved ${plural(holds.length, "pre-approved line")} and queued them for a Claude for Chrome batch. Nothing was posted to QBO.${closedNote(closed)}`,
  };
}

// ---------------------------------------------------------------- questions

export interface RouteHoldsInput {
  hold_ids: ID[];
  audience: "client" | "internal";
  question_text: string;
  category: QuestionCategory;
  /** CPA-only context. Stored with the question, never exported or emailed. */
  internal_context: string | null;
}

/**
 * Send one or more held lines to the open-items queue as ONE numbered question.
 * Client questions start as drafts: they reach the client only through an export
 * or email the CPA approves. Internal questions never leave the app.
 */
export async function routeHolds(
  store: Store,
  user: SessionUser,
  input: RouteHoldsInput,
): Promise<{ message: string; question: OpenQuestion }> {
  if (input.audience !== "client" && input.audience !== "internal") throw new Error("Choose who the question is for.");
  if (!QUESTION_CATEGORIES.includes(input.category)) throw new Error("Choose a category for the question.");
  if (!input.question_text.trim()) throw new Error("Write the question first.");
  const holds = await loadHolds(store, input.hold_ids);
  const ctx = await holdContext(store, holds[0].entity_id);
  if (holds.length > 1 && (new Set(holds.map((h) => h.group_key)).size !== 1 || !holds[0].group_key)) {
    throw new Error("One question covers one group of repetitive charges. Route other lines on their own.");
  }
  for (const h of holds) {
    if (h.status !== "open") throw new Error(`This line is no longer open: ${lineLabel(h)}. Refresh the queue.`);
  }

  const question = await createQuestion(store, user, {
    entity_id: ctx.entity.id,
    audience: input.audience,
    category: input.category,
    question_text: input.question_text,
    hold_item_ids: holds.map((h) => h.id),
    amount_cents: holds.reduce((s, h) => s + h.amount_cents, 0),
    period: holds[0].period,
    internal_context: input.internal_context?.trim() || null,
  });
  const status = input.audience === "client" ? "client_question" : "internal_question";
  for (const h of holds) await store.update("hold_items", h.id, { status });

  await audit(store, user, {
    action: input.audience === "client" ? "hold.route_client" : "hold.route_internal",
    subject_type: "hold_item",
    subject_id: holds.length === 1 ? holds[0].id : null,
    client_id: ctx.entity.client_id,
    entity_id: ctx.entity.id,
    summary: `${plural(holds.length, "held line")} routed to ${input.audience === "client" ? "client" : "internal CPA"} question #${question.question_no} (${ctx.entity.short_name})`,
    detail: {
      question_id: question.id,
      question_no: question.question_no,
      category: input.category,
      hold_ids: holds.map((h) => h.id),
      amount_cents: question.amount_cents,
    },
  });
  await refreshPeriods(store, ctx.entity.id, holds);
  return {
    question,
    message:
      input.audience === "client"
        ? `Added to Client Questions as draft #${question.question_no}. It is sent only when you approve an export or email.`
        : `Added to Internal CPA Questions as #${question.question_no}. It is never exported or emailed.`,
  };
}

// ---------------------------------------------------------------- reopen and dismiss

/** How a dismissed line cites its reason. Reopening removes it again. */
const DISMISS_CITATION_PREFIX = "No entry needed: ";

/**
 * Take a hold out of any draft batch it was placed in. Draft batches are working
 * sets, not approvals: an undecided line must never sit in one. A batch the CPA
 * already approved is not touched (and the hold cannot be reopened).
 */
async function withdrawFromDraftBatches(store: Store, hold: HoldItem): Promise<number> {
  const items = await store.list("qbo_action_items", { where: { hold_item_id: hold.id } });
  let withdrawn = 0;
  for (const item of items) {
    const batch = await store.get("qbo_action_batches", item.batch_id);
    if (!batch) continue;
    if (batch.status !== "draft") {
      throw new Error(`This line is in batch ${batch.batch_no}, which is already approved for Claude for Chrome. It cannot be reopened here.`);
    }
    await store.remove("qbo_action_items", { id: item.id });
    const rest = await store.list("qbo_action_items", { where: { batch_id: batch.id }, orderBy: "seq" });
    if (rest.length === 0) {
      await store.remove("qbo_action_batches", { id: batch.id });
    } else {
      for (const [i, r] of rest.entries()) if (r.seq !== i + 1) await store.update("qbo_action_items", r.id, { seq: i + 1 });
      await store.update("qbo_action_batches", batch.id, {
        control_count: rest.length,
        control_sum_cents: rest.reduce((s, r) => s + r.match_amount_cents, 0),
      });
    }
    withdrawn += 1;
  }
  return withdrawn;
}

/** Send an approved (not yet batched) or dismissed hold back to open. The earlier decision stays in the audit log. */
export async function reopenHold(store: Store, user: SessionUser, holdId: ID): Promise<{ message: string }> {
  const hold = await store.get("hold_items", holdId);
  if (!hold) throw new Error("That held line could not be found.");
  if (hold.status === "posted") {
    throw new Error("This line is already posted in QBO. Correct it with a proposed adjustment instead.");
  }
  if (hold.status === "batched") {
    const items = await store.list("qbo_action_items", { where: { hold_item_id: hold.id } });
    const batches = items.length > 0 ? await store.list("qbo_action_batches", { where: { id: items.map((i) => i.batch_id) } }) : [];
    const draft = batches.find((b) => b.status === "draft");
    throw new Error(
      draft && batches.every((b) => b.status === "draft")
        ? `This line is in draft batch ${draft.batch_no}. Discard that draft in the Batch Runner first, then reopen the line.`
        : "This line is in a Claude for Chrome batch that is already approved, so it cannot be reopened here.",
    );
  }
  if (hold.status !== "approved" && hold.status !== "dismissed") throw new Error("Only an approved or dismissed line can be reopened.");
  const entity = await store.get("entities", hold.entity_id);
  if (!entity) throw new Error("That entity could not be found.");

  const withdrawn = hold.status === "approved" ? await withdrawFromDraftBatches(store, hold) : 0;

  // A dismissal replaced the citation with the reason. Put the earlier source back, so
  // an open line never cites "No entry needed". The reason stays in the audit log.
  const restored: { citation?: string | null } = {};
  if (hold.status === "dismissed" && hold.citation?.startsWith(DISMISS_CITATION_PREFIX)) {
    const [last] = await store.list("audit_logs", {
      where: { action: "hold.dismiss", subject_id: hold.id },
      orderBy: "created_at",
      ascending: false,
      limit: 1,
    });
    const before = last?.detail?.citation_before;
    restored.citation = typeof before === "string" && before.trim() ? before : null;
  }

  await store.update("hold_items", hold.id, {
    ...restored,
    status: "open",
    decided_category: null,
    decided_event: null,
    decided_bucket: null,
    decided_payee: null,
    decided_memo: null,
    decided_splits: null,
    decided_by: null,
    decided_at: null,
  });
  await audit(store, user, {
    action: "hold.reopen",
    subject_type: "hold_item",
    subject_id: hold.id,
    client_id: entity.client_id,
    entity_id: entity.id,
    summary: `Reopened ${formatUsd(hold.amount_cents)} ${hold.bank_description} (${entity.short_name}), was ${hold.status}`,
    detail: {
      previous_status: hold.status,
      previous_decision: {
        category: hold.decided_category,
        memo: hold.decided_memo,
        splits: hold.decided_splits,
        decided_by: hold.decided_by,
        decided_at: hold.decided_at,
        citation: hold.citation,
      },
      withdrawn_from_draft_batches: withdrawn,
    },
  });
  await refreshCloseStatus(store, entity.id, hold.period);
  return {
    message: `Sent back to open.${withdrawn > 0 ? " It was taken out of its draft batch." : ""}`,
  };
}

/** Set a line aside because it needs no entry. Nothing is deleted: the hold stays, marked dismissed, with the reason. */
export async function dismissHold(
  store: Store,
  user: SessionUser,
  holdId: ID,
  reason: string,
): Promise<{ message: string }> {
  const text = noEmDash(reason ?? "").replace(/\s+/g, " ").trim();
  if (text.length < 3) throw new Error("Say why this line needs no entry.");
  const hold = await store.get("hold_items", holdId);
  if (!hold) throw new Error("That held line could not be found.");
  if (!PENDING_STATUSES.includes(hold.status)) throw new Error("Only a line that is still pending can be dismissed.");
  const entity = await store.get("entities", hold.entity_id);
  if (!entity) throw new Error("That entity could not be found.");
  const account = await store.get("accounts", hold.account_id);

  await store.update("hold_items", hold.id, {
    status: "dismissed",
    citation: `${DISMISS_CITATION_PREFIX}${text}`,
    decided_by: user.name,
    decided_at: new Date().toISOString(),
  });
  await audit(store, user, {
    action: "hold.dismiss",
    subject_type: "hold_item",
    subject_id: hold.id,
    client_id: entity.client_id,
    entity_id: entity.id,
    summary: `Dismissed ${formatUsd(hold.amount_cents)} ${hold.bank_description} (${entity.short_name}${account ? ` ${maskAccount(account.account_mask)}` : ""}): ${text}`,
    detail: { reason: text, previous_status: hold.status, citation_before: hold.citation },
  });
  const closed = await closeSettledQuestions(store, user, entity, [hold.id]);
  await refreshCloseStatus(store, entity.id, hold.period);
  return { message: `Dismissed. The line stays on record with your reason.${closedNote(closed)}` };
}
