"use server";

import { runAction, type ActionResult } from "@/lib/action";
import { toCents } from "@/lib/format";
import { markDocumentReviewed, saveManualBalances, startExtraction, type PublicJob } from "@/lib/ingest/pipeline";

/**
 * Document Vault actions. The pipeline functions write the audit entries and
 * refresh the close status themselves, so every caller gets the same trail.
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function id(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 64) throw new Error("That document could not be found.");
  return value.trim();
}

function amount(value: unknown, label: string): number {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new Error(`Enter the ${label} from the statement.`);
  const cents = toCents(text);
  if (cents === null) throw new Error(`The ${label} "${text}" is not an amount. Enter it as printed, for example 12,345.67.`);
  return cents;
}

/**
 * Balances keyed from a statement by the CPA: for a PDF that Claude has not read
 * or a CSV that carries no balances. Amounts arrive as typed and are converted
 * to cents here, so nothing is rounded in the browser.
 */
export async function saveManualBalancesAction(input: {
  documentId: string;
  statementEndDate: string;
  opening: string;
  ending: string;
}): Promise<ActionResult<{ status: string }>> {
  return runAction(async ({ user, store }) => {
    const statementEndDate = typeof input?.statementEndDate === "string" ? input.statementEndDate.trim() : "";
    if (!DATE_RE.test(statementEndDate)) throw new Error("Enter the statement end date.");
    const res = await saveManualBalances(store, user, {
      documentId: id(input?.documentId),
      statementEndDate,
      openingCents: amount(input?.opening, "opening balance"),
      endingCents: amount(input?.ending, "ending balance"),
    });
    return { message: res.message, data: { status: res.document.parse_status } };
  });
}

/** Start reading a stored PDF with Claude. A statement returns a job that the browser then steps. */
export async function startExtractionAction(documentId: string): Promise<ActionResult<{ job: PublicJob | null }>> {
  return runAction(async ({ user, store }) => {
    const res = await startExtraction(store, user, id(documentId));
    return { message: res.message, data: { job: res.job } };
  });
}

/** The CPA checked the flagged items against the source. Never available for a statement that does not foot. */
export async function markReviewedAction(documentId: string): Promise<ActionResult<{ status: string }>> {
  return runAction(async ({ user, store }) => {
    const res = await markDocumentReviewed(store, user, id(documentId));
    return { message: res.message, data: { status: res.document.parse_status } };
  });
}
