"use server";

import { runAction, type ActionResult } from "@/lib/action";
import type { ReconStatus } from "@/lib/db/types";
import { BATCH_STATUS_LABEL, RECON_STATUS_LABEL } from "@/lib/engine/chrome";
import { formatUsd, plural, toCents } from "@/lib/format";
import {
  applyRunReport,
  approveBatch,
  createBatches,
  discardDraftBatch,
  failBatch,
  setReconStatus,
  startBatch,
  verifyBatch,
  type ScreenshotInput,
} from "@/lib/services/batches";

import type { ReconOutcome, RunReportOutcome } from "./types";

/**
 * Server actions for the Claude for Chrome runner. Each one is a single,
 * explicit CPA click. None of them talks to QBO: they only record what the CPA
 * approved, what Claude for Chrome reported and what the CPA verified. The
 * audit entry and the close status refresh happen in the service.
 */

function text(value: unknown, what: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${what} is missing.`);
  return value.trim();
}

async function screenshotFrom(form: FormData): Promise<ScreenshotInput | null> {
  const file = form.get("screenshot");
  if (!(file instanceof File) || file.size === 0) return null;
  return { name: file.name || "screenshot", mimeType: file.type || "application/octet-stream", bytes: new Uint8Array(await file.arrayBuffer()) };
}

/** Group the account's approved holds for the month into draft batches. */
export async function createBatchesAction(accountId: string, period: string): Promise<ActionResult<{ batchIds: string[] }>> {
  return runAction(async ({ store, user }) => {
    const batches = await createBatches(store, user, text(accountId, "The account"), text(period, "The month"));
    const lines = batches.reduce((s, b) => s + b.control_count, 0);
    return {
      message: `${plural(batches.length, "draft batch", "draft batches")} created from ${plural(lines, "approved line")}. Review and approve each one.`,
      data: { batchIds: batches.map((b) => b.id) },
    };
  });
}

/** The CPA's approval: releases the prompt and the JSON export. */
export async function approveBatchAction(batchId: string): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const batch = await approveBatch(store, user, text(batchId, "The batch"));
    return { message: `Batch ${batch.batch_no} approved. It is ${BATCH_STATUS_LABEL.approved} for Claude for Chrome.` };
  });
}

export async function startBatchAction(batchId: string): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const batch = await startBatch(store, user, text(batchId, "The batch"));
    return { message: `Batch ${batch.batch_no} is ${BATCH_STATUS_LABEL.in_progress}.` };
  });
}

/** Check a pasted run report against the control totals and record what it says about each line. */
export async function applyRunReportAction(batchId: string, report: string): Promise<ActionResult<RunReportOutcome>> {
  return runAction(async ({ store, user }) => {
    if (typeof report !== "string") throw new Error("Paste the run report first.");
    if (report.length > 200_000) throw new Error("That is too long to be a run report. Paste only Claude for Chrome's reply.");
    const result = await applyRunReport(store, user, text(batchId, "The batch"), report);
    return { data: { stored: result.stored, verification: result.verification } };
  });
}

/**
 * Mark a batch Verified in QBO. Fields: batchId, method ("report" or "manual"),
 * report (the pasted text), itemIds (JSON array of ticked line ids), confirmed
 * ("yes"), note, screenshot (file). The service checks the report or the ticks
 * again, so the button state in the browser is never what decides.
 */
export async function verifyBatchAction(form: FormData): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const batchId = text(form.get("batchId"), "The batch");
    const method = form.get("method");
    const note = typeof form.get("note") === "string" ? (form.get("note") as string) : null;
    const screenshot = await screenshotFrom(form);

    if (method === "report") {
      const batch = await verifyBatch(store, user, batchId, {
        method: "report",
        reportText: text(form.get("report"), "The run report"),
        note,
        screenshot,
      });
      return { message: `Batch ${batch.batch_no} is ${BATCH_STATUS_LABEL.verified}. The control totals matched.` };
    }
    if (method === "manual") {
      let ids: unknown = [];
      try {
        ids = JSON.parse(String(form.get("itemIds") ?? "[]"));
      } catch {
        ids = [];
      }
      const confirmedItemIds = Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : [];
      const batch = await verifyBatch(store, user, batchId, {
        method: "manual",
        confirmedItemIds,
        confirmed: form.get("confirmed") === "yes",
        note,
        screenshot,
      });
      return { message: `Batch ${batch.batch_no} is ${BATCH_STATUS_LABEL.verified} by manual check.` };
    }
    throw new Error("Choose how this batch was verified.");
  });
}

export async function failBatchAction(batchId: string, note: string): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const batch = await failBatch(store, user, text(batchId, "The batch"), typeof note === "string" ? note : "");
    return { message: `Batch ${batch.batch_no} marked ${BATCH_STATUS_LABEL.failed}. Its unposted lines are back in Approved.` };
  });
}

export async function discardDraftBatchAction(batchId: string): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    await discardDraftBatch(store, user, text(batchId, "The batch"));
    return { message: "Draft discarded. Its lines are back in Approved." };
  });
}

const RECON_STATUSES: ReconStatus[] = ["not_ready", "ready", "in_progress", "verified"];

/**
 * Move a reconciliation along. Fields: accountPeriodId, status, and for
 * "verified": difference (the Difference QBO showed, as typed), noAdjustment
 * ("yes"), note, screenshot (file). Only a typed $0.00 with no adjustment
 * verifies. Any other figure is recorded and the reconciliation stays in
 * progress. The message comes back in the data so the card can show a refusal
 * in coral instead of a success toast.
 */
export async function setReconStatusAction(form: FormData): Promise<ActionResult<ReconOutcome>> {
  return runAction<ReconOutcome>(async ({ store, user }) => {
    const accountPeriodId = text(form.get("accountPeriodId"), "The account and month");
    const status = form.get("status") as ReconStatus;
    if (!RECON_STATUSES.includes(status)) throw new Error("That is not a reconciliation status.");
    const note = typeof form.get("note") === "string" ? (form.get("note") as string) : null;

    if (status !== "verified") {
      const ap = await setReconStatus(store, user, accountPeriodId, status, { note });
      return { data: { status: ap.recon_status, verified: false, message: `Reconciliation marked ${RECON_STATUS_LABEL[ap.recon_status]}.` } };
    }

    const typed = form.get("difference");
    const difference = typeof typed === "string" ? toCents(typed) : null;
    if (difference === null) throw new Error("Type the Difference exactly as QBO shows it, for example 0.00.");
    const ap = await setReconStatus(store, user, accountPeriodId, "verified", {
      difference_cents: difference === 0 ? 0 : difference,
      note,
      screenshot: await screenshotFrom(form),
      no_adjustment: form.get("noAdjustment") === "yes",
    });
    if (ap.recon_status === "verified") {
      return { data: { status: ap.recon_status, verified: true, message: "Reconciliation verified in QBO at $0.00 difference." } };
    }
    // Recorded, not verified. The card shows the figure in coral and the status stays In Progress.
    return {
      data: {
        status: ap.recon_status,
        verified: false,
        message: `Not verified: QBO showed a Difference of ${formatUsd(difference)}. The figure is recorded and the reconciliation stays In Progress.`,
      },
    };
  });
}
