"use server";

import { runAction, type ActionResult } from "@/lib/action";
import type { ID } from "@/lib/db/types";
import { formatUsd } from "@/lib/format";
import { proposeAdvanceReclass } from "@/lib/services/touring";

/**
 * Propose moving a label advance from income to a liability account. This only
 * adds a row to Proposed Adjustments for the CPA to decide. Nothing is posted.
 */
export async function proposeAdvanceReclassAction(qboTransactionId: ID, toAccount: string): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const row = await proposeAdvanceReclass(store, user, qboTransactionId, toAccount);
    return {
      message: `Proposed: ${formatUsd(row.amount_cents)} from ${row.from_account} to ${row.to_account}. Review it in Proposed Adjustments.`,
    };
  });
}
