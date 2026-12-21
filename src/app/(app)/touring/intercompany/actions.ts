"use server";

import { runAction, type ActionResult } from "@/lib/action";
import type { ID } from "@/lib/db/types";
import { formatUsd, periodLabel, plural } from "@/lib/format";
import { getScope } from "@/lib/scope";
import { addManualPair, decideIntercompanyPair, scanIntercompany, type ManualPairInput } from "@/lib/services/touring";

/** Scan the client's statement lines for the month in scope and store new suggestions. */
export async function scanIntercompanyAction(clientId: ID): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const { period } = await getScope();
    const { created, scanned } = await scanIntercompany(store, user, clientId, period);
    return {
      message:
        created.length > 0
          ? `Scanned ${plural(scanned, "statement line")} for ${periodLabel(period)}: ${plural(created.length, "new suggested pair")}. Confirm or reject each one.`
          : `Scanned ${plural(scanned, "statement line")} for ${periodLabel(period)}: no new pairs. Every match found is already in the table.`,
    };
  });
}

export async function confirmPairAction(pairId: ID): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const pair = await decideIntercompanyPair(store, user, pairId, "confirmed");
    return { message: `Confirmed. ${formatUsd(pair.amount_cents)} now counts in the Due-To / Due-From schedule.` };
  });
}

export async function rejectPairAction(pairId: ID, note: string): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const pair = await decideIntercompanyPair(store, user, pairId, "rejected", note);
    return { message: `Rejected. ${formatUsd(pair.amount_cents)} is not treated as intercompany.` };
  });
}

/** A pair the CPA enters by hand. Entering it is the confirmation. */
export async function addManualPairAction(input: ManualPairInput): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const pair = await addManualPair(store, user, input);
    return { message: `Added and confirmed a pair of ${formatUsd(pair.amount_cents)}.` };
  });
}
