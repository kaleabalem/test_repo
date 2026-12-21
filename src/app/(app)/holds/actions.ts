"use server";

import { z } from "zod";

import { runAction } from "@/lib/action";
import { audit } from "@/lib/audit";
import type { ID, Job } from "@/lib/db/types";
import { QUESTION_CATEGORIES } from "@/lib/db/types";
import { retryJob, startClassifyJob, stepClassifyJob } from "@/lib/services/classify";
import {
  approveHold,
  approveHoldGroup,
  approveLane,
  dismissHold,
  reopenHold,
  routeHolds,
  type ApproveGroupInput,
  type ApproveHoldInput,
  type RouteHoldsInput,
} from "@/lib/services/holds";

import type { ClaudeJobView } from "./hold-logic";

// Server actions are public endpoints: the shape of every argument is checked
// here, and the services then check the values against the books.
const idSchema = z.string().min(1).max(100);
const idsSchema = z.array(idSchema).min(1).max(500);
const classificationSchema = z.object({
  category: z.string().max(200),
  event: z.string().max(120),
  bucket: z.string().max(120),
  payee: z.string().max(200),
  detail: z.string().max(300),
});
const basisSchema = z.object({
  kind: z.enum(["", "document", "client_confirmed", "cpa_judgment"]),
  note: z.string().max(500),
});
const centsSchema = z.number().int().min(0).max(1_000_000_000_000).nullable();
const approveSchema = z.object({
  hold_id: idSchema,
  classification: classificationSchema,
  splits: z
    .array(
      z.object({
        category: z.string().max(200),
        amount_cents: z.number().int().min(-1_000_000_000_000).max(1_000_000_000_000).nullable(),
        memo: z.string().max(300),
      }),
    )
    .max(25)
    .nullable(),
  basis: basisSchema,
  flags_confirmed: z.boolean(),
  rule: z
    .object({
      name: z.string().max(200),
      pattern: z.string().max(400),
      match_type: z.enum(["contains", "starts_with", "exact", "regex"]),
      direction: z.enum(["any", "inflow", "outflow"]),
      amount_min_cents: centsSchema,
      amount_max_cents: centsSchema,
      this_account_only: z.boolean(),
      pre_approved: z.boolean(),
      detail_template: z.string().max(300),
      confirm_conflicts: z.boolean(),
    })
    .nullable(),
});
const groupSchema = z.object({
  hold_ids: idsSchema,
  classification: classificationSchema,
  basis: basisSchema,
  flags_confirmed: z.boolean(),
});
const routeSchema = z.object({
  hold_ids: idsSchema,
  audience: z.enum(["client", "internal"]),
  question_text: z.string().min(1).max(1000),
  category: z.enum(QUESTION_CATEGORIES),
  internal_context: z.string().max(1000).nullable(),
});

function read<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error("That request could not be read. Refresh the page and try again.");
  return parsed.data;
}

// ---------------------------------------------------------------- decisions

/** Approve one held line. It is queued for a Claude for Chrome batch; nothing posts to QBO. */
export async function approveHoldAction(input: ApproveHoldInput) {
  return runAction(async ({ user, store }) => {
    const res = await approveHold(store, user, read(approveSchema, input));
    return { message: res.message, data: { rule_id: res.rule_id } };
  });
}

/** Approve a group of repetitive charges with one classification. */
export async function approveGroupAction(input: ApproveGroupInput) {
  return runAction(async ({ user, store }) => {
    const res = await approveHoldGroup(store, user, read(groupSchema, input));
    return { message: res.message, data: { approved: res.approved } };
  });
}

/** Approve the pre-approved lane of one entity. Still the CPA's explicit click. */
export async function approveLaneAction(holdIds: ID[]) {
  return runAction(async ({ user, store }) => {
    const res = await approveLane(store, user, read(idsSchema, holdIds));
    return { message: res.message, data: { approved: res.approved } };
  });
}

/** Route one line, or one group of repetitive charges, to the open-items queue as one numbered question. */
export async function routeHoldsAction(input: RouteHoldsInput) {
  return runAction(async ({ user, store }) => {
    const res = await routeHolds(store, user, read(routeSchema, input));
    return { message: res.message, data: { question_no: res.question.question_no } };
  });
}

export async function reopenHoldAction(holdId: ID) {
  return runAction(async ({ user, store }) => reopenHold(store, user, read(idSchema, holdId)));
}

export async function dismissHoldAction(holdId: ID, reason: string) {
  return runAction(async ({ user, store }) =>
    dismissHold(store, user, read(idSchema, holdId), read(z.string().max(500), reason)),
  );
}

// ---------------------------------------------------------------- Improve suggestions with Claude

const jobView = (job: Job): ClaudeJobView => ({
  id: job.id,
  status: job.status,
  total: job.total,
  done: job.done,
  error: job.error,
});

/** Queue a Claude review of one account's open holds for the month. Only suggestions change. */
export async function startClaudeJobAction(accountPeriodId: ID) {
  return runAction(async ({ user, store }) => {
    const job = await startClassifyJob(store, user, read(idSchema, accountPeriodId));
    return { data: jobView(job) };
  });
}

/** Process the next batches of a Claude review. Called repeatedly until the job is done or failed. */
export async function stepClaudeJobAction(jobId: ID) {
  return runAction(async ({ user, store }) => {
    const before = await store.get("jobs", read(idSchema, jobId));
    if (!before || before.kind !== "categorize") throw new Error("That Claude review could not be found.");
    const job = await stepClassifyJob(store, before.id, 20_000);
    if (job.status !== before.status && (job.status === "done" || job.status === "failed")) {
      const entity = await store.get("entities", job.entity_id);
      await audit(store, user, {
        action: job.status === "done" ? "classify.done" : "classify.failed",
        subject_type: "job",
        subject_id: job.id,
        client_id: entity?.client_id ?? null,
        entity_id: job.entity_id,
        summary:
          job.status === "done"
            ? `Claude reviewed ${job.done} of ${job.total} open holds. Suggestions only: nothing was approved`
            : `Claude review stopped at ${job.done} of ${job.total} open holds: ${job.error ?? "no response"}`,
        detail: { account_id: job.account_id, period: job.period, done: job.done, total: job.total },
      });
    }
    return {
      message: job.status === "done" ? "Claude finished. Suggestions were updated; every line still waits for your approval." : undefined,
      data: jobView(job),
    };
  });
}

/** Put a failed Claude review back in the queue. It resumes from the last finished batch. */
export async function retryClaudeJobAction(jobId: ID) {
  return runAction(async ({ user, store }) => {
    const before = await store.get("jobs", read(idSchema, jobId));
    if (!before || before.kind !== "categorize") throw new Error("That Claude review could not be found.");
    const job = await retryJob(store, before.id);
    if (before.status === "failed") {
      const entity = await store.get("entities", job.entity_id);
      await audit(store, user, {
        action: "classify.retry",
        subject_type: "job",
        subject_id: job.id,
        client_id: entity?.client_id ?? null,
        entity_id: job.entity_id,
        summary: `Retried the Claude review from ${job.done} of ${job.total} open holds`,
        detail: { account_id: job.account_id, period: job.period, previous_error: before.error },
      });
    }
    return { data: jobView(job) };
  });
}
