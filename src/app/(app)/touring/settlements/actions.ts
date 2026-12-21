"use server";

import { runAction, type ActionResult } from "@/lib/action";
import type { ID } from "@/lib/db/types";
import { formatMoney, formatUsd } from "@/lib/format";
import { getScope } from "@/lib/scope";
import {
  extractSettlementPdf,
  matchSettlementDeposit,
  reopenSettlementVariance,
  resolveSettlementVariance,
  saveSettlement,
  unmatchSettlement,
  type SettlementExtraction,
  type SettlementInput,
} from "@/lib/services/touring";

/** Add a settlement, or edit one when `id` is given. The net is recomputed from the line items. */
export async function saveSettlementAction(input: SettlementInput, id?: ID | null): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const row = await saveSettlement(store, user, input, id);
    const net = formatMoney(row.net_per_settlement_cents, { symbol: true, currency: row.currency });
    return { message: `${id ? "Saved" : "Added"} ${row.venue}. Net per settlement ${net}.` };
  });
}

/** Match the deposit the CPA picked. A deposit that does not tie leaves a variance, to the cent. */
export async function matchDepositAction(settlementId: ID, statementLineId: ID): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const row = await matchSettlementDeposit(store, user, settlementId, statementLineId);
    return {
      message:
        row.variance_cents === 0
          ? `Matched. The ${formatUsd(row.matched_deposit_cents)} deposit ties to the settlement.`
          : `Deposit matched with a ${formatUsd(row.variance_cents)} variance. It stays open until you record what explains it.`,
    };
  });
}

export async function unmatchDepositAction(settlementId: ID): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const row = await unmatchSettlement(store, user, settlementId);
    return { message: `Deposit unmatched from ${row.venue}.` };
  });
}

/** Record what explains a variance. The variance amount is kept and stays on screen. */
export async function resolveVarianceAction(settlementId: ID, note: string): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const row = await resolveSettlementVariance(store, user, settlementId, note);
    return { message: `Explanation recorded. The ${formatUsd(row.variance_cents)} variance stays on the settlement.` };
  });
}

export async function reopenVarianceAction(settlementId: ID): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const row = await reopenSettlementVariance(store, user, settlementId);
    return { message: `Variance on ${row.venue} is open again.` };
  });
}

/** Read a settlement PDF with Claude. Returns figures to review: nothing is added to the tracker here. */
export async function extractSettlementAction(form: FormData): Promise<ActionResult<SettlementExtraction>> {
  return runAction(async ({ store, user }) => {
    const entityId = form.get("entity_id");
    const file = form.get("file");
    if (typeof entityId !== "string" || !entityId) throw new Error("Pick the entity this settlement belongs to first.");
    if (!(file instanceof File)) throw new Error("Choose a settlement PDF.");
    const scope = await getScope();
    const data = await extractSettlementPdf(
      store,
      user,
      entityId,
      { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) },
      scope.period,
    );
    return { message: `Read ${data.file_name}. Review the figures before saving.`, data };
  });
}
