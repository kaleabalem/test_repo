import "server-only";

import { audit } from "@/lib/audit";
import type { SessionUser } from "@/lib/auth";
import type { Store } from "@/lib/db";
import type { Entity, ID, ISODate, Period, ProposedAdjustment } from "@/lib/db/types";
import { clientSafe, formatDateUS, formatUsd, noEmDash, periodLabel, toCents } from "@/lib/format";

const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;
const ISO_DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/** "Touring Income to Label Advances (Recoupable), $75,000.00" */
function moveText(adj: Pick<ProposedAdjustment, "from_account" | "to_account" | "amount_cents">): string {
  return `${adj.from_account} to ${adj.to_account}, ${formatUsd(adj.amount_cents)}`;
}

function refText(adj: Pick<ProposedAdjustment, "qbo_row_ref">): string {
  return adj.qbo_row_ref ? `QBO row ${adj.qbo_row_ref}` : "no QBO row reference";
}

function auditDetail(adj: ProposedAdjustment, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    period: adj.period,
    qbo_row_ref: adj.qbo_row_ref,
    txn_date: adj.txn_date,
    description: adj.description,
    from_account: adj.from_account,
    to_account: adj.to_account,
    amount_cents: adj.amount_cents,
    source: adj.source,
    ...extra,
  };
}

async function loadAdjustment(store: Store, id: ID): Promise<{ adj: ProposedAdjustment; entity: Entity }> {
  const adj = await store.get("proposed_adjustments", id);
  if (!adj) throw new Error("That adjustment could not be found.");
  const entity = await store.get("entities", adj.entity_id);
  if (!entity) throw new Error("The entity for this adjustment could not be found.");
  if (entity.is_excluded) throw new Error(`${entity.short_name} is excluded and is not adjusted here.`);
  return { adj, entity };
}

function statusText(adj: ProposedAdjustment): string {
  const who = adj.decided_by ? ` by ${adj.decided_by}` : "";
  switch (adj.status) {
    case "approved":
      return `already approved${who}`;
    case "rejected":
      return `already rejected${who}`;
    case "posted":
      return "already marked as posted in QBO";
    default:
      return "still waiting for a decision";
  }
}

/**
 * The CPA's decision on a proposed adjustment. Approving is only a decision: the
 * app never posts to QBO. The correction is made by hand in QBO and confirmed
 * afterwards with `markAdjustmentPosted`.
 *
 * A proposal can be approved or rejected. An approval can still be withdrawn
 * (rejected) until the correction is confirmed as posted. Posted is final.
 */
export async function decideAdjustment(
  store: Store,
  user: SessionUser,
  id: ID,
  decision: "approved" | "rejected",
): Promise<ProposedAdjustment> {
  const { adj, entity } = await loadAdjustment(store, id);
  const allowed = decision === "approved" ? adj.status === "proposed" : adj.status === "proposed" || adj.status === "approved";
  if (!allowed) throw new Error(`This adjustment is ${statusText(adj)}. Refresh the page to see where it stands.`);

  const updated = await store.update("proposed_adjustments", id, {
    status: decision,
    decided_by: user.name,
    decided_at: new Date().toISOString(),
  });
  const verb = decision === "approved" ? "Approved" : adj.status === "approved" ? "Withdrew approval and rejected" : "Rejected";
  await audit(store, user, {
    action: decision === "approved" ? "adjustment.approve" : "adjustment.reject",
    subject_type: "proposed_adjustment",
    subject_id: id,
    client_id: entity.client_id,
    entity_id: entity.id,
    summary: `${verb} proposed adjustment for ${entity.short_name}, ${periodLabel(adj.period)}, ${refText(adj)}: ${moveText(adj)}`,
    detail: auditDetail(adj, { previous_status: adj.status }),
  });
  return updated;
}

/**
 * The CPA confirms that the approved correction was made in QBO by hand. The
 * decision fields keep who approved it and when: who confirmed the posting, and
 * when, is recorded in the audit log.
 */
export async function markAdjustmentPosted(store: Store, user: SessionUser, id: ID): Promise<ProposedAdjustment> {
  const { adj, entity } = await loadAdjustment(store, id);
  if (adj.status !== "approved") {
    throw new Error(
      adj.status === "proposed"
        ? "Approve this adjustment before marking it as posted in QBO."
        : `This adjustment is ${statusText(adj)}.`,
    );
  }
  // The database requires decided_by on anything that is no longer proposed.
  const updated = await store.update("proposed_adjustments", id, {
    status: "posted",
    decided_by: adj.decided_by ?? user.name,
    decided_at: adj.decided_at ?? new Date().toISOString(),
  });
  await audit(store, user, {
    action: "adjustment.posted",
    subject_type: "proposed_adjustment",
    subject_id: id,
    client_id: entity.client_id,
    entity_id: entity.id,
    summary: `Confirmed posted in QBO by hand for ${entity.short_name}, ${periodLabel(adj.period)}, ${refText(adj)}: ${moveText(adj)}`,
    detail: auditDetail(adj, { approved_by: adj.decided_by, approved_at: adj.decided_at }),
  });
  return updated;
}

export interface ManualAdjustmentInput {
  entityId: ID;
  period: Period;
  qboRowRef?: string | null;
  txnDate?: ISODate | null;
  description: string;
  fromAccount: string;
  toAccount: string;
  /** As typed, for example "1,250.00". */
  amount: string;
  reason: string;
}

/** A proposal the CPA writes by hand. It starts as proposed, like every other one. */
export async function createManualAdjustment(
  store: Store,
  user: SessionUser,
  input: ManualAdjustmentInput,
): Promise<ProposedAdjustment> {
  const entity = input.entityId ? await store.get("entities", input.entityId) : null;
  if (!entity) throw new Error("Choose the entity this adjustment belongs to.");
  if (entity.is_excluded) throw new Error(`${entity.short_name} is excluded and is not adjusted here.`);
  if (!PERIOD.test(input.period)) throw new Error("That is not a valid month.");

  // Free text is stored masked (last four digits only) and without em dashes.
  const description = clientSafe(input.description).trim();
  const fromAccount = clientSafe(input.fromAccount).trim();
  const toAccount = clientSafe(input.toAccount).trim();
  const reason = clientSafe(input.reason).trim();
  // A row reference is a QBO export id, not an account identifier, so it is kept as typed.
  const rowRef = noEmDash(input.qboRowRef ?? "").trim().slice(0, 40) || null;
  const txnDate = (input.txnDate ?? "").trim() || null;

  if (!description) throw new Error("Describe the correction.");
  if (!fromAccount || !toAccount) throw new Error("Enter both the account the amount is in now and the account it should move to.");
  if (fromAccount.toLowerCase() === toAccount.toLowerCase()) throw new Error("The from and to accounts are the same.");
  if (!reason) throw new Error("Give the reason, with the document or answer that supports it.");
  if (txnDate && !ISO_DATE.test(txnDate)) throw new Error("That is not a valid transaction date.");
  const cents = toCents(input.amount);
  if (cents === null || cents <= 0) throw new Error("Enter the amount as a positive number, for example 1,250.00.");

  const [created] = await store.insert("proposed_adjustments", [
    {
      entity_id: entity.id,
      period: input.period,
      qbo_row_ref: rowRef,
      txn_date: txnDate,
      description,
      from_account: fromAccount,
      to_account: toAccount,
      amount_cents: cents,
      reason,
      source: "manual",
      status: "proposed",
    },
  ]);
  await audit(store, user, {
    action: "adjustment.create",
    subject_type: "proposed_adjustment",
    subject_id: created.id,
    client_id: entity.client_id,
    entity_id: entity.id,
    summary: `Proposed a manual adjustment for ${entity.short_name}, ${periodLabel(created.period)}, ${refText(created)}: ${moveText(created)}`,
    detail: auditDetail(created, { reason }),
  });
  return created;
}

/**
 * The plain instruction the CPA follows (or pastes) to make the correction in
 * QBO by hand. When the QBO row is larger than the adjustment, the instruction
 * is a split of that row, not a recode of the whole row.
 *
 * `qboRowCents` is the amount of the cited QBO row when the latest export has it.
 */
export function qboCorrectionText(
  adj: Pick<ProposedAdjustment, "qbo_row_ref" | "txn_date" | "from_account" | "to_account" | "amount_cents" | "description">,
  entity: Pick<Entity, "name" | "qbo_company_name">,
  qboRowCents: number | null = null,
): string {
  const company = entity.qbo_company_name ?? `the QBO company for ${entity.name}`;
  const dated = adj.txn_date ? ` dated ${formatDateUS(adj.txn_date)}` : "";
  const amount = Math.abs(adj.amount_cents);
  const rowTotal = qboRowCents === null ? null : Math.abs(qboRowCents);

  if (!adj.qbo_row_ref) {
    return `In ${company}, find the transaction${dated} for "${adj.description}" and move ${formatUsd(amount)} from ${adj.from_account} to ${adj.to_account}. Do not change the total amount or the date.`;
  }
  if (rowTotal !== null && rowTotal > amount) {
    return `In ${company}, open row ${adj.qbo_row_ref}${dated} (${formatUsd(rowTotal)} total) and split it: move ${formatUsd(amount)} from ${adj.from_account} to ${adj.to_account} and leave ${formatUsd(rowTotal - amount)} in ${adj.from_account}. Do not change the total amount or the date.`;
  }
  return `In ${company}, open row ${adj.qbo_row_ref}${dated} and change the category from ${adj.from_account} to ${adj.to_account}. Amount ${formatUsd(amount)}. Do not change the amount or date.`;
}
