import "server-only";

import { audit } from "@/lib/audit";
import type { SessionUser } from "@/lib/auth";
import type { Store } from "@/lib/db";
import type { Account, DraftSnapshot, Entity, HoldItem, ID, Period, QboTransaction, StatementLine } from "@/lib/db/types";
import { currentCategorization, diffDrafts, totalsByCategory, type ChangeDraft, type SnapshotLineDraft } from "@/lib/engine/drafts";
import { clientSafe, periodLabel, plural } from "@/lib/format";

const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Where a draft line comes from: the statement line, and the QBO row it is matched to today. */
export interface LineSource {
  account_id: ID;
  account_name: string;
  account_mask: string;
  line_no: number;
  /** Row reference of the matched QBO line, when the tie-out has matched one. */
  qbo_row_ref: string | null;
}

export interface DraftInputs {
  entity: Entity;
  /** Statement lines of the entity and month, in statement order, account by account. */
  lines: StatementLine[];
  holds: HoldItem[];
  /** Statement line id to the QBO row the tie-out matched it to. */
  txnByLineId: Map<ID, QboTransaction>;
  accountById: Map<ID, Account>;
}

/**
 * Everything `currentCategorization` needs for one entity and month: its
 * statement lines, the holds on them and the QBO row each line is matched to.
 *
 * Only this entity's rows are read, so a draft can never mix entities. Lines of
 * accounts flagged as excluded are left out: excluded accounts are never swept
 * into a close.
 */
export async function loadDraftInputs(store: Store, entityId: ID, period: Period): Promise<DraftInputs> {
  const entity = await store.get("entities", entityId);
  if (!entity) throw new Error("That entity could not be found.");

  const [accounts, allLines, holds, matches] = await Promise.all([
    store.list("accounts", { where: { entity_id: entityId }, orderBy: "name" }),
    store.list("statement_lines", { where: { entity_id: entityId, period } }),
    store.list("hold_items", { where: { entity_id: entityId, period } }),
    store.list("reconciliation_matches", { where: { entity_id: entityId, period } }),
  ]);

  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const accountOrder = new Map(accounts.map((a, i) => [a.id, i]));
  const lines = allLines
    .filter((l) => {
      const account = accountById.get(l.account_id);
      return account !== undefined && !account.is_excluded;
    })
    .sort(
      (a, b) =>
        (accountOrder.get(a.account_id) ?? 0) - (accountOrder.get(b.account_id) ?? 0) ||
        a.line_no - b.line_no ||
        a.id.localeCompare(b.id),
    );

  // A statement line can be matched to an outstanding QBO row from an earlier
  // month, so the matched rows are read by id and not by period.
  const paired = matches.filter((m) => m.statement_line_id && m.qbo_transaction_id);
  const txnIds = [...new Set(paired.map((m) => m.qbo_transaction_id!))];
  const txns = txnIds.length > 0 ? await store.list("qbo_transactions", { where: { id: txnIds, entity_id: entityId } }) : [];
  const txnById = new Map(txns.map((t) => [t.id, t]));
  const txnByLineId = new Map<ID, QboTransaction>();
  for (const m of paired) {
    const txn = txnById.get(m.qbo_transaction_id!);
    if (txn) txnByLineId.set(m.statement_line_id!, txn);
  }

  return { entity, lines, holds, txnByLineId, accountById };
}

/** The line-by-line categorization as it stands right now. This is what the next draft would freeze. */
export function categorize(inputs: DraftInputs): SnapshotLineDraft[] {
  return currentCategorization(inputs.entity.id, inputs.lines, inputs.holds, inputs.txnByLineId);
}

/** Source citation for every statement line, keyed by the line key stored on draft and change log rows. */
export function lineSources(inputs: DraftInputs): Map<string, LineSource> {
  const out = new Map<string, LineSource>();
  for (const l of inputs.lines) {
    const account = inputs.accountById.get(l.account_id);
    out.set(l.id, {
      account_id: l.account_id,
      account_name: account?.name ?? "Unknown account",
      account_mask: account?.account_mask ?? "",
      line_no: l.line_no,
      qbo_row_ref: inputs.txnByLineId.get(l.id)?.row_ref ?? null,
    });
  }
  return out;
}

export interface SavedDraft {
  snapshot: DraftSnapshot;
  /** The draft this one was compared against, or null for Draft 1. */
  previous: DraftSnapshot | null;
  /** Line-by-line differences from the previous draft, as written to the change log. */
  changes: ChangeDraft[];
}

/**
 * Freeze the current categorization of one entity and month as the next draft
 * (Draft 1, Draft 2, Draft 3...).
 *
 * Writes the snapshot, one snapshot line per statement line and, when an earlier
 * draft exists, the change log against the latest one. Nothing is recomputed or
 * netted: every line carries the amount on the statement, and its category is
 * the CPA's decision, else what QBO has, else Unclassified / Hold.
 *
 * Drafts and change logs are append-only. Nothing here updates or deletes an
 * earlier draft, and no other code path does either.
 */
export async function saveDraft(
  store: Store,
  user: SessionUser,
  entityId: ID,
  period: Period,
  label?: string | null,
): Promise<SavedDraft> {
  if (!PERIOD.test(period)) throw new Error("That is not a valid month.");
  const inputs = await loadDraftInputs(store, entityId, period);
  const { entity } = inputs;
  if (entity.is_excluded) {
    throw new Error(`${entity.short_name} is excluded and takes no part in a close, so it has no drafts.`);
  }

  const lines = categorize(inputs);
  if (lines.length === 0) {
    throw new Error(
      `There are no statement lines for ${entity.short_name} in ${periodLabel(period)} yet. Upload a statement before saving a draft.`,
    );
  }

  const existing = await store.list("draft_snapshots", { where: { entity_id: entityId, period } });
  const previous = existing.reduce<DraftSnapshot | null>((top, s) => (!top || s.draft_no > top.draft_no ? s : top), null);
  const draftNo = (previous?.draft_no ?? 0) + 1;
  const previousLines = previous ? await store.list("draft_snapshot_lines", { where: { snapshot_id: previous.id } }) : [];
  const changes = previous ? diffDrafts(entityId, period, previousLines, lines) : [];

  const cleanLabel = clientSafe(label ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);

  const [snapshot] = await store.insert("draft_snapshots", [
    {
      entity_id: entityId,
      period,
      draft_no: draftNo,
      label: cleanLabel,
      line_count: lines.length,
      totals: totalsByCategory(lines),
      created_by: user.name,
      created_at: new Date().toISOString(),
    },
  ]);
  await store.insert(
    "draft_snapshot_lines",
    lines.map((l) => ({ snapshot_id: snapshot.id, ...l })),
  );
  if (previous && changes.length > 0) {
    await store.insert(
      "change_logs",
      changes.map((ch) => ({
        ...ch,
        from_snapshot_id: previous.id,
        to_snapshot_id: snapshot.id,
        created_at: snapshot.created_at,
      })),
    );
  }

  const against = previous
    ? `${plural(changes.length, "line")} changed since Draft ${previous.draft_no}`
    : "first draft, nothing to compare against";
  await audit(store, user, {
    action: "draft.save",
    subject_type: "draft_snapshot",
    subject_id: snapshot.id,
    client_id: entity.client_id,
    entity_id: entity.id,
    summary: `Saved Draft ${draftNo} for ${entity.short_name}, ${periodLabel(period)}${cleanLabel ? ` (${cleanLabel})` : ""}: ${plural(lines.length, "statement line")}, ${against}`,
    detail: {
      period,
      draft_no: draftNo,
      label: cleanLabel,
      line_count: lines.length,
      previous_draft_no: previous?.draft_no ?? null,
      lines_changed: changes.length,
      totals: snapshot.totals,
    },
  });

  return { snapshot, previous, changes };
}
