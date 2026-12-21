"use server";

import { runAction, type ActionResult } from "@/lib/action";
import type { CertificateStatus, ID, ISODate } from "@/lib/db/types";
import { formatUsd } from "@/lib/format";
import {
  createWithholding,
  setCertificateStatus,
  updateWithholdingNotes,
  type WithholdingInput,
} from "@/lib/services/touring";

export async function addWithholdingAction(input: WithholdingInput): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const row = await createWithholding(store, user, input);
    return { message: `Added ${formatUsd(row.withheld_cents)} of ${row.jurisdiction} withholding to the ledger.` };
  });
}

/** Move a certificate to a status, with the date of that step. */
export async function setCertificateStatusAction(id: ID, status: CertificateStatus, on: ISODate | null): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const row = await setCertificateStatus(store, user, id, status, on);
    return { message: `${row.jurisdiction} certificate status updated.` };
  });
}

export async function saveWithholdingNotesAction(id: ID, notes: string): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    await updateWithholdingNotes(store, user, id, notes);
    return { message: "Notes saved." };
  });
}
