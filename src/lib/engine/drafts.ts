/**
 * Versioned drafts. A draft is a frozen copy of how every line in an entity's
 * month was categorized. Comparing two drafts gives a line-by-line change log.
 */

import type { NewRow } from "@/lib/db/defaults";
import type { DraftSnapshotLine, HoldItem, ID, Period, QboTransaction, StatementLine } from "@/lib/db/types";

import { parseMemo, UNCLASSIFIED } from "./rules";

export interface SnapshotLineDraft {
  entity_id: ID;
  line_key: string;
  txn_date: string;
  description: string;
  amount_cents: number;
  category: string;
  bucket: string;
}

/**
 * Current categorization of every statement line: the CPA's decision if there is
 * one, otherwise what QBO already has, otherwise Unclassified / Hold.
 */
export function currentCategorization(
  entityId: ID,
  lines: StatementLine[],
  holds: HoldItem[],
  txnByLineId: Map<ID, QboTransaction>,
): SnapshotLineDraft[] {
  const holdByLine = new Map(holds.filter((h) => h.statement_line_id).map((h) => [h.statement_line_id!, h]));
  return lines.map((l) => {
    const hold = holdByLine.get(l.id);
    const txn = txnByLineId.get(l.id);
    let category = UNCLASSIFIED;
    let bucket = "";
    if (hold && hold.decided_category && ["approved", "batched", "posted"].includes(hold.status)) {
      category = hold.decided_category;
      bucket = hold.decided_bucket ?? "";
    } else if (txn?.category) {
      category = txn.category;
      bucket = parseMemo(txn.memo)?.bucket ?? "";
    }
    return {
      entity_id: entityId,
      line_key: l.id,
      txn_date: l.posted_date,
      description: l.description,
      amount_cents: l.amount_cents,
      category,
      bucket,
    };
  });
}

export function totalsByCategory(lines: Pick<DraftSnapshotLine, "category" | "amount_cents">[]): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const l of lines) totals[l.category] = (totals[l.category] ?? 0) + l.amount_cents;
  return totals;
}

export type ChangeDraft = Omit<NewRow<"change_logs">, "from_snapshot_id" | "to_snapshot_id">;

type Comparable = Pick<
  DraftSnapshotLine,
  "line_key" | "txn_date" | "description" | "amount_cents" | "category" | "bucket"
>;

/** Line-by-line differences between two drafts. Added and removed lines are included. */
export function diffDrafts(entityId: ID, period: Period, before: Comparable[], after: Comparable[]): ChangeDraft[] {
  const prev = new Map(before.map((l) => [l.line_key, l]));
  const next = new Map(after.map((l) => [l.line_key, l]));
  const out: ChangeDraft[] = [];
  for (const [key, n] of next) {
    const p = prev.get(key);
    if (!p) {
      out.push({ entity_id: entityId, period, line_key: key, txn_date: n.txn_date, description: n.description, amount_cents: n.amount_cents, old_category: "(not in prior draft)", new_category: n.category, old_bucket: "", new_bucket: n.bucket });
    } else if (p.category !== n.category || p.bucket !== n.bucket) {
      out.push({ entity_id: entityId, period, line_key: key, txn_date: n.txn_date, description: n.description, amount_cents: n.amount_cents, old_category: p.category, new_category: n.category, old_bucket: p.bucket, new_bucket: n.bucket });
    }
  }
  for (const [key, p] of prev) {
    if (!next.has(key)) {
      out.push({ entity_id: entityId, period, line_key: key, txn_date: p.txn_date, description: p.description, amount_cents: p.amount_cents, old_category: p.category, new_category: "(removed)", old_bucket: p.bucket, new_bucket: "" });
    }
  }
  return out.sort((a, b) => a.txn_date.localeCompare(b.txn_date) || a.description.localeCompare(b.description));
}
