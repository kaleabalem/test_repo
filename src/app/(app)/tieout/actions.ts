"use server";

import { runAction } from "@/lib/action";
import { audit } from "@/lib/audit";
import { loadCloseSnapshot } from "@/lib/close-data";
import { loadWorkspace } from "@/lib/data";
import type { Store } from "@/lib/db";
import type { Job } from "@/lib/db/types";
import { buildWaterfall } from "@/lib/engine/tieout";
import { formatDate, formatUsd, maskAccount, noEmDash, periodLabel, plural, toCents } from "@/lib/format";
import { llmAvailable } from "@/lib/llm/client";
import { investigateVariance } from "@/lib/llm/investigate";
import { retryJob, startClassifyJob, stepClassifyJob } from "@/lib/services/classify";
import { refreshCloseStatus } from "@/lib/services/close";
import { checkDrift, driftSummary } from "@/lib/services/drift";
import { runAccountTieout } from "@/lib/services/tieout";

import { buildInvestigationRows, loadTieoutData } from "./data";
import { runSentence, type DriftView, type JobView, type LeadsView, type RunSummary } from "./model";

const VERIFIED_LOCK =
  "This month is verified at $0.00, so its tie-out is locked. If QBO changed afterwards, use Check closed months for changes.";

const jobView = (job: Job): JobView => ({ id: job.id, status: job.status, total: job.total, done: job.done, error: job.error });

// ---------------------------------------------------------------- tie-out

/** Run the tie-out for one account and month. The service stores the result and writes the audit entry. */
export async function runTieoutAction(accountPeriodId: string) {
  return runAction<RunSummary>(async ({ store, user }) => {
    const ap = await store.get("account_periods", accountPeriodId);
    if (!ap) throw new Error("That account and month could not be found.");
    // A verified month must keep unexplained at exactly $0.00. Its result is not replaced here.
    if (ap.recon_status === "verified") throw new Error(VERIFIED_LOCK);

    const run = await runAccountTieout(store, user, accountPeriodId);
    const summary: RunSummary = {
      matched: run.counts.matched - run.counts.amount_mismatch,
      amount_mismatch: run.counts.amount_mismatch,
      missing: run.counts.missing_after_cutoff + run.counts.missing_before_cutoff,
      qbo_only: run.counts.qbo_only,
      unexplained_cents: run.waterfall.unexplained_cents ?? 0,
      new_holds: run.newHolds,
    };
    return { message: runSentence(summary), data: summary };
  });
}

/**
 * Run the tie-out for every included account in scope that has a statement and a
 * QBO balance. Each account is run on its own: entities are never mixed, and one
 * failure does not stop the others.
 */
export async function runAllReadyAction() {
  return runAction<{ ran: number; tied: number; open: number; failed: number }>(async ({ store, user }) => {
    const snap = await loadCloseSnapshot();
    const period = snap.ws.scope.period;
    const included = new Map(snap.ws.includedAccounts.map((a) => [a.id, a]));
    const ready = snap.accountPeriods
      .filter(
        (ap) =>
          ap.period === period &&
          included.has(ap.account_id) &&
          ap.ending_balance_cents !== null &&
          ap.qbo_balance_cents !== null &&
          ap.recon_status !== "verified",
      )
      .sort((a, b) => a.entity_id.localeCompare(b.entity_id) || a.account_id.localeCompare(b.account_id));
    if (ready.length === 0) {
      throw new Error(`No account in ${periodLabel(period)} has both a statement and a QBO balance waiting for a tie-out.`);
    }

    let tied = 0;
    let open = 0;
    const failures: string[] = [];
    for (const ap of ready) {
      const account = included.get(ap.account_id)!;
      try {
        const run = await runAccountTieout(store, user, ap.id);
        if ((run.waterfall.unexplained_cents ?? 0) === 0) tied += 1;
        else open += 1;
      } catch (err) {
        failures.push(`${account.name} ${maskAccount(account.account_mask)}: ${err instanceof Error ? err.message : "could not run"}`);
      }
    }

    const ran = tied + open;
    const parts = [`Ran ${plural(ran, "tie-out")} for ${periodLabel(period)}: ${tied} at $0.00 unexplained`];
    if (open > 0) parts.push(`${open} with an unexplained amount`);
    let message = `${parts.join(", ")}.`;
    if (failures.length > 0) message += ` ${plural(failures.length, "account")} could not run. ${failures.join(" ")}`;
    return { message, data: { ran, tied, open, failed: failures.length } };
  });
}

// ---------------------------------------------------------------- closed-period drift

export async function checkDriftAction() {
  return runAction<DriftView>(async ({ store, user }) => {
    const ws = await loadWorkspace();
    const result = await checkDrift(store, user, ws.entityIds);
    const summary = driftSummary(result);
    return {
      message: summary,
      data: {
        checked: result.checked,
        drifted: result.drifted,
        raised: result.raised,
        notComparable: result.not_comparable,
        summary,
        months: result.months.map((m) => ({ label: m.label, raised: m.raised, accountPeriodId: m.account_period_id })),
      },
    };
  });
}

// ---------------------------------------------------------------- feed cutoff and QBO balance

function parseIsoDate(value: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]) ? value : null;
}

/**
 * Edit the two inputs the tie-out cannot read from the statement: the date the
 * bank feed had loaded through, and the QBO register balance at the statement
 * end date. Nothing else is touched: no match, no hold and no line. The stored
 * unexplained amount is recomputed from the new balance so it never goes stale.
 */
export async function updateTieoutInputsAction(accountPeriodId: string, input: { feedCutoffDate: string; qboBalance: string }) {
  return runAction<{ changed: boolean; rerun: boolean }>(async ({ store, user }) => {
    const data = await loadTieoutData(store, accountPeriodId);
    if (!data) throw new Error("That account and month could not be found.");
    const { ap, account, entity } = data;
    if (account.is_excluded || entity.is_excluded) throw new Error("This account is excluded and is not reconciled here.");
    if (ap.recon_status === "verified") throw new Error(VERIFIED_LOCK);

    const rawDate = input.feedCutoffDate.trim();
    const cutoff = rawDate === "" ? null : parseIsoDate(rawDate);
    if (rawDate !== "" && cutoff === null) throw new Error("Enter the feed cutoff as a date.");

    const rawBalance = input.qboBalance.trim();
    let balance: number | null;
    if (rawBalance === "") {
      if (ap.qbo_balance_cents !== null) {
        throw new Error("Enter the QBO register balance. A balance that is on file cannot be blanked out here.");
      }
      balance = null;
    } else {
      const cents = toCents(rawBalance);
      if (cents === null) throw new Error("Enter the QBO balance as a dollar amount, for example 12,345.67.");
      // Same convention as the statement import: what is owed on a card is a negative balance.
      balance = account.account_type === "credit_card" ? -Math.abs(cents) : cents;
    }

    const cutoffChanged = cutoff !== ap.feed_cutoff_date;
    const balanceChanged = balance !== ap.qbo_balance_cents;
    if (!cutoffChanged && !balanceChanged) return { message: "Nothing changed.", data: { changed: false, rerun: false } };

    const run = ap.tieout_run_at !== null;
    const unexplained = run
      ? buildWaterfall({ ...ap, qbo_balance_cents: balance }, data.lines, data.txns, data.matches).unexplained_cents
      : ap.unexplained_cents;
    const now = new Date().toISOString();
    await store.update("account_periods", ap.id, {
      feed_cutoff_date: cutoff,
      qbo_balance_cents: balance,
      unexplained_cents: unexplained,
      updated_at: now,
    });
    await refreshCloseStatus(store, entity.id, ap.period);

    const label = `${entity.short_name} ${account.name} ${maskAccount(account.account_mask)}, ${periodLabel(ap.period)}`;
    const changes: string[] = [];
    if (cutoffChanged) {
      changes.push(`feed cutoff ${ap.feed_cutoff_date ? formatDate(ap.feed_cutoff_date, { year: true }) : "not set"} to ${cutoff ? formatDate(cutoff, { year: true }) : "not set"}`);
    }
    if (balanceChanged) {
      changes.push(`QBO balance ${ap.qbo_balance_cents === null ? "not set" : formatUsd(ap.qbo_balance_cents)} to ${balance === null ? "not set" : formatUsd(balance)}`);
    }
    await audit(store, user, {
      action: "tieout.cutoff",
      subject_type: "account_period",
      subject_id: ap.id,
      client_id: entity.client_id,
      entity_id: entity.id,
      summary: `Tie-out inputs edited for ${label}: ${changes.join("; ")}`,
      detail: {
        before: { feed_cutoff_date: ap.feed_cutoff_date, qbo_balance_cents: ap.qbo_balance_cents, unexplained_cents: ap.unexplained_cents },
        after: { feed_cutoff_date: cutoff, qbo_balance_cents: balance, unexplained_cents: unexplained },
      },
    });

    return {
      message: run ? "Saved. Run the tie-out again so the result reflects the change." : "Saved. Run the tie-out when the statement and the QBO export are both in.",
      data: { changed: true, rerun: run },
    };
  });
}

// ---------------------------------------------------------------- hygiene alerts

async function alertSubject(store: Store, alertId: string) {
  const alert = await store.get("hygiene_alerts", alertId);
  if (!alert) throw new Error("That alert could not be found.");
  const entity = await store.get("entities", alert.entity_id);
  return { alert, entity };
}

/** The CPA has seen the alert. It stays on the page and stays in the record. */
export async function acknowledgeAlertAction(alertId: string) {
  return runAction(async ({ store, user }) => {
    const { alert, entity } = await alertSubject(store, alertId);
    if (alert.status !== "open") throw new Error("Only an open alert can be acknowledged.");
    await store.update("hygiene_alerts", alert.id, { status: "acknowledged" });
    await audit(store, user, {
      action: "alert.acknowledge",
      subject_type: "hygiene_alert",
      subject_id: alert.id,
      client_id: entity?.client_id ?? null,
      entity_id: alert.entity_id,
      summary: `Acknowledged alert: ${alert.title}`,
      detail: { kind: alert.kind, account_id: alert.account_id, period: alert.period, amount_cents: alert.amount_cents },
    });
    return { message: "Alert acknowledged." };
  });
}

/** Resolve an alert with a note saying what was found. The alert is kept, never deleted. */
export async function resolveAlertAction(alertId: string, note: string) {
  return runAction(async ({ store, user }) => {
    const text = noEmDash(note).trim();
    if (text.length < 3) throw new Error("Write a short note saying how this was resolved.");
    const { alert, entity } = await alertSubject(store, alertId);
    if (alert.status === "resolved") throw new Error("This alert is already resolved.");
    await store.update("hygiene_alerts", alert.id, { status: "resolved", resolved_note: text });
    await audit(store, user, {
      action: "alert.resolve",
      subject_type: "hygiene_alert",
      subject_id: alert.id,
      client_id: entity?.client_id ?? null,
      entity_id: alert.entity_id,
      summary: `Resolved alert: ${alert.title}`,
      detail: { kind: alert.kind, account_id: alert.account_id, period: alert.period, amount_cents: alert.amount_cents, note: text, was: alert.status },
    });
    return { message: "Alert resolved. It stays on file with your note." };
  });
}

// ---------------------------------------------------------------- Claude

/**
 * Ask Claude where an unexplained amount might come from. The answer is a list
 * of leads to check. It changes nothing: not the variance, not a match, not a hold.
 */
export async function askForLeadsAction(accountPeriodId: string) {
  return runAction<LeadsView>(async ({ store, user }) => {
    if (!llmAvailable()) throw new Error("Claude is not configured. Add ANTHROPIC_API_KEY to enable leads.");
    const data = await loadTieoutData(store, accountPeriodId);
    if (!data) throw new Error("That account and month could not be found.");
    const { ap, account, entity, waterfall } = data;
    if (account.is_excluded || entity.is_excluded) throw new Error("This account is excluded and is not reconciled here.");
    const unexplained = waterfall.unexplained_cents;
    if (unexplained === null) throw new Error("There is no difference to investigate until the statement and the QBO balance are both on file.");
    if (unexplained === 0) throw new Error("Unexplained is $0.00. There is nothing to investigate.");

    // Alerts on this account for the month, plus earlier closed months that changed afterwards.
    const alerts = (await store.list("hygiene_alerts", { where: { account_id: account.id } })).filter(
      (a) => a.status !== "resolved" && a.period !== null && (a.period === ap.period || (a.kind === "closed_period_drift" && a.period < ap.period)),
    );

    const result = await investigateVariance(
      store,
      {
        entity,
        account,
        waterfall,
        rows: buildInvestigationRows(data),
        alerts: alerts.map((a) => `${a.title}${a.amount_cents !== null ? ` (${formatUsd(a.amount_cents)})` : ""}`),
      },
      { client_id: entity.client_id, entity_id: entity.id, period: ap.period },
    );

    await audit(store, user, {
      action: "tieout.leads",
      subject_type: "account_period",
      subject_id: ap.id,
      client_id: entity.client_id,
      entity_id: entity.id,
      summary: `Asked Claude for leads on ${formatUsd(unexplained)} unexplained, ${entity.short_name} ${account.name} ${maskAccount(account.account_mask)}, ${periodLabel(ap.period)}: ${plural(result.hypotheses.length, "lead")}`,
      detail: { unexplained_cents: unexplained, leads: result.hypotheses.length, model: result.model },
    });

    return {
      data: {
        leads: result.hypotheses,
        cannot_tell: result.cannot_tell,
        model: result.model,
        unexplained_cents: unexplained,
      },
    };
  });
}

/** Start (or pick up) the job that lets Claude improve the open hold suggestions for this account and month. */
export async function startClassifyAction(accountPeriodId: string) {
  return runAction<JobView>(async ({ store, user }) => {
    const job = await startClassifyJob(store, user, accountPeriodId);
    return { data: jobView(job) };
  });
}

/** Work through the next batches of a classification job. Called repeatedly until it is done or failed. */
export async function stepClassifyAction(jobId: string) {
  return runAction<JobView>(async ({ store }) => {
    const job = await stepClassifyJob(store, jobId, 20_000);
    return { data: jobView(job) };
  });
}

/** Put a failed job back in the queue. It resumes at the batch that failed. */
export async function retryClassifyAction(jobId: string) {
  return runAction<JobView>(async ({ store, user }) => {
    const before = await store.get("jobs", jobId);
    const job = await retryJob(store, jobId);
    if (before?.status === "failed") {
      const entity = await store.get("entities", job.entity_id);
      await audit(store, user, {
        action: "classify.retry",
        subject_type: "job",
        subject_id: job.id,
        client_id: entity?.client_id ?? null,
        entity_id: job.entity_id,
        summary: `Retried Claude hold review at ${job.done} of ${job.total}`,
      });
    }
    return { data: jobView(job) };
  });
}
