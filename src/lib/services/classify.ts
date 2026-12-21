import "server-only";

import { audit } from "@/lib/audit";
import type { SessionUser } from "@/lib/auth";
import type { Store } from "@/lib/db";
import type { DocumentRow, HoldItem, ID, Job } from "@/lib/db/types";
import { classifyLine, type Classification } from "@/lib/engine/classify";
import { daysBetween, formatUsd } from "@/lib/format";
import { classifyBatchWithClaude, type ClaudeLine, type Evidence } from "@/lib/llm/classify";
import { llmAvailable, LlmError } from "@/lib/llm/client";

import { clientSiblings } from "./close";

/** Lines per Claude call. Small enough to finish well inside a serverless request. */
const CHUNK = 30;
const MAX_ATTEMPTS = 3;

const SUPPORTING: DocumentRow["doc_type"][] = ["invoice", "settlement", "wire_confirmation", "loan_schedule", "other"];

/** Holds Claude can still improve: undecided, and not already backed by a standing rule. */
function eligible(h: HoldItem): boolean {
  return h.status === "open" && h.evidence_type !== "standing_rule" && h.source !== "claude" && h.statement_line_id !== null;
}

/**
 * Queue a Claude review of an account's open holds for a month. The rules engine
 * has already given each hold a suggestion; Claude reads the bank text alongside
 * any supporting documents in the vault and improves what it can.
 *
 * The job is resumable: `stepClassifyJob` processes a few batches per call and
 * records which holds are done, so a 500-line statement survives timeouts,
 * retries and a closed browser tab.
 */
export async function startClassifyJob(store: Store, user: SessionUser, accountPeriodId: ID): Promise<Job> {
  if (!llmAvailable()) throw new Error("Claude is not configured. Add ANTHROPIC_API_KEY to use AI suggestions.");
  const ap = await store.get("account_periods", accountPeriodId);
  if (!ap) throw new Error("That account and month could not be found.");
  const holds = await store.list("hold_items", { where: { account_id: ap.account_id, period: ap.period } });
  const todo = holds.filter(eligible);
  if (todo.length === 0) throw new Error("There are no open holds for Claude to review on this account.");

  const running = await store.list("jobs", {
    where: { kind: "categorize", account_id: ap.account_id, period: ap.period, status: ["queued", "running"] },
  });
  if (running[0]) return running[0];

  const [job] = await store.insert("jobs", [
    {
      kind: "categorize",
      entity_id: ap.entity_id,
      account_id: ap.account_id,
      period: ap.period,
      status: "queued",
      total: todo.length,
      done: 0,
      cursor: { processed_ids: [] },
    },
  ]);
  const entity = await store.get("entities", ap.entity_id);
  await audit(store, user, {
    action: "classify.start",
    subject_type: "job",
    subject_id: job.id,
    client_id: entity?.client_id ?? null,
    entity_id: ap.entity_id,
    summary: `Asked Claude to review ${todo.length} open holds`,
  });
  return job;
}

/** Supporting documents whose total matches the line amount and whose date is close. */
function evidenceFor(hold: HoldItem, docs: DocumentRow[]): Evidence[] {
  const out: Evidence[] = [];
  for (const d of docs) {
    const f = d.parse_summary?.facts;
    if (!f || f.total_cents === null) continue;
    if (Math.abs(f.total_cents) !== Math.abs(hold.amount_cents)) continue;
    if (f.doc_date && Math.abs(daysBetween(f.doc_date, hold.txn_date)) > 60) continue;
    out.push({
      type: "document",
      ref: d.file_name,
      text: `${f.kind}${f.party ? ` from ${f.party}` : ""}${f.doc_date ? ` dated ${f.doc_date}` : ""}, total ${formatUsd(f.total_cents)}. ${f.summary}`,
    });
  }
  return out;
}

/**
 * Process the next batches of a classification job, for at most `budgetMs`.
 * Call it repeatedly until the returned job is "done" or "failed".
 */
export async function stepClassifyJob(store: Store, jobId: ID, budgetMs = 40_000): Promise<Job> {
  const started = Date.now();
  let job = await store.get("jobs", jobId);
  if (!job) throw new Error("That job could not be found.");
  if (job.status === "done" || job.status === "failed") return job;
  if (!job.account_id || !job.period) throw new Error("That job is missing its account.");

  const account = await store.get("accounts", job.account_id);
  const entity = account ? await store.get("entities", account.entity_id) : null;
  if (!account || !entity) throw new Error("That account could not be found.");

  const [coa, rules, docs, siblings] = await Promise.all([
    store.list("coa_accounts", { where: { entity_id: entity.id } }),
    store.list("standing_rules", { where: { entity_id: entity.id, is_active: true } }),
    store.list("documents", { where: { entity_id: entity.id, doc_type: SUPPORTING } }),
    clientSiblings(store, entity.client_id),
  ]);
  const ctx = { entity, account, rules, coa, siblings };
  const processed = new Set(job.cursor?.processed_ids ?? []);
  job = await store.update("jobs", job.id, { status: "running", error: null, updated_at: new Date().toISOString() });

  while (Date.now() - started < budgetMs) {
    const holds = await store.list("hold_items", { where: { account_id: account.id, period: job.period! } });
    const batch = holds.filter((h) => eligible(h) && !processed.has(h.id)).slice(0, CHUNK);
    if (batch.length === 0) {
      return store.update("jobs", job.id, {
        status: "done",
        done: job.total,
        cursor: { processed_ids: [...processed] },
        updated_at: new Date().toISOString(),
      });
    }

    const lines: ClaudeLine[] = batch.map((h) => {
      const line = {
        id: h.statement_line_id!,
        account_id: h.account_id,
        posted_date: h.txn_date,
        amount_cents: h.amount_cents,
        description: h.bank_description,
      };
      const base: Classification = classifyLine(line, ctx);
      return { line, base, evidence: evidenceFor(h, docs) };
    });

    try {
      const results = await classifyBatchWithClaude(store, {
        entity,
        account,
        coa,
        rules,
        lines,
        scope: { client_id: entity.client_id, entity_id: entity.id, period: job.period, job_id: job.id },
      });
      for (const h of batch) {
        const r = results.get(h.statement_line_id!);
        processed.add(h.id);
        if (!r) continue; // Claude skipped the line: the rules-based suggestion stands.
        // A hold the CPA decided while the job was running is left alone.
        const current = await store.get("hold_items", h.id);
        if (!current || current.status !== "open") continue;
        const c = r.classification;
        await store.update("hold_items", h.id, {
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
          source: "claude",
          model: r.model,
        });
      }
      job = await store.update("jobs", job.id, {
        done: Math.min(job.total, processed.size),
        attempts: 0,
        cursor: { processed_ids: [...processed] },
        updated_at: new Date().toISOString(),
      });
    } catch (err) {
      const retryable = err instanceof LlmError ? err.retryable : false;
      const attempts = job.attempts + 1;
      const message = err instanceof Error ? err.message : "Claude did not respond.";
      // Progress so far is saved, so a retry picks up at the batch that failed.
      return store.update("jobs", job.id, {
        status: retryable && attempts < MAX_ATTEMPTS ? "running" : "failed",
        attempts,
        error: message,
        cursor: { processed_ids: [...processed], note: `Stopped at ${processed.size} of ${job.total}` },
        updated_at: new Date().toISOString(),
      });
    }
  }
  return job;
}

/** Put a failed job back in the queue. It resumes from the last finished batch. */
export async function retryJob(store: Store, jobId: ID): Promise<Job> {
  const job = await store.get("jobs", jobId);
  if (!job) throw new Error("That job could not be found.");
  if (job.status !== "failed") return job;
  return store.update("jobs", job.id, { status: "queued", attempts: 0, error: null, updated_at: new Date().toISOString() });
}
