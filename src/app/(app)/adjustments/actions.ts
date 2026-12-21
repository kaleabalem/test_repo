"use server";

import { runAction } from "@/lib/action";
import {
  createManualAdjustment,
  decideAdjustment,
  markAdjustmentPosted,
  type ManualAdjustmentInput,
} from "@/lib/services/adjustments";

function requireId(id: unknown): string {
  if (typeof id !== "string" || !id) throw new Error("That adjustment could not be found.");
  return id;
}

/** The CPA approves a proposed correction. Nothing is posted: the correction is made in QBO by hand. */
export async function approveAdjustmentAction(id: string) {
  return runAction(async ({ store, user }) => {
    await decideAdjustment(store, user, requireId(id), "approved");
    return { message: "Approved. Make the correction in QBO, then mark it as posted." };
  });
}

export async function rejectAdjustmentAction(id: string) {
  return runAction(async ({ store, user }) => {
    await decideAdjustment(store, user, requireId(id), "rejected");
    return { message: "Rejected. Nothing changes in QBO." };
  });
}

/** The CPA confirms the approved correction was made in QBO by hand. */
export async function markAdjustmentPostedAction(id: string) {
  return runAction(async ({ store, user }) => {
    await markAdjustmentPosted(store, user, requireId(id));
    return { message: "Marked as posted in QBO." };
  });
}

export async function createAdjustmentAction(input: ManualAdjustmentInput) {
  return runAction(async ({ store, user }) => {
    const text = (v: unknown): string => (typeof v === "string" ? v : "");
    const created = await createManualAdjustment(store, user, {
      entityId: text(input?.entityId),
      period: text(input?.period),
      qboRowRef: text(input?.qboRowRef),
      txnDate: text(input?.txnDate),
      description: text(input?.description),
      fromAccount: text(input?.fromAccount),
      toAccount: text(input?.toAccount),
      amount: text(input?.amount),
      reason: text(input?.reason),
    });
    return { message: "Proposal added to the queue.", data: { id: created.id } };
  });
}
