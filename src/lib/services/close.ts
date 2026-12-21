import "server-only";

import type { Store } from "@/lib/db";
import type { Account, AccountPeriod, ClosePeriod, CloseStatus, Entity, ID, Period } from "@/lib/db/types";
import { accountFacts, deriveAccountStatus, packageDueOn, reconDueOn, rollupStatus } from "@/lib/engine/close";
import type { SiblingAccount } from "@/lib/engine/classify";

/** The account's row for a month, created on first use. */
export async function ensureAccountPeriod(store: Store, account: Account, entity: Entity, period: Period): Promise<AccountPeriod> {
  const existing = await store.find("account_periods", { account_id: account.id, period });
  if (existing) return existing;
  const [created] = await store.insert("account_periods", [
    {
      account_id: account.id,
      entity_id: account.entity_id,
      period,
      recon_due_on: reconDueOn(period, account, entity),
    },
  ]);
  return created;
}

/** The entity's row for a month, created on first use. */
export async function ensureClosePeriod(store: Store, entity: Entity, period: Period): Promise<ClosePeriod> {
  const existing = await store.find("close_periods", { entity_id: entity.id, period });
  if (existing) return existing;
  const [created] = await store.insert("close_periods", [
    { entity_id: entity.id, period, package_due_on: packageDueOn(period, entity) },
  ]);
  return created;
}

/**
 * Recompute where an entity's close stands for a month, from the facts: is the
 * statement in, has the tie-out run, are holds pending, is the reconciliation
 * verified at $0.00, has the package gone out. Status is never set by hand, so
 * the tracker cannot drift from the work.
 *
 * Call after anything that changes those facts: an upload, a tie-out, a hold
 * decision, a batch or reconciliation verification, a package send.
 */
export async function refreshCloseStatus(store: Store, entityId: ID, period: Period): Promise<void> {
  const entity = await store.get("entities", entityId);
  if (!entity) return;
  // An excluded entity takes no part in a close, so no month is opened for it here. A month
  // that was opened before the entity was excluded keeps its row and its status (see below).
  if (entity.is_excluded && !(await store.find("close_periods", { entity_id: entity.id, period }))) return;
  const [accounts, aps, holds, batches] = await Promise.all([
    store.list("accounts", { where: { entity_id: entityId } }),
    store.list("account_periods", { where: { entity_id: entityId, period } }),
    store.list("hold_items", { where: { entity_id: entityId, period } }),
    store.list("qbo_action_batches", { where: { entity_id: entityId, period } }),
  ]);
  const closePeriod = await ensureClosePeriod(store, entity, period);
  const included = new Set(accounts.filter((a) => a.is_active && !a.is_excluded).map((a) => a.id));
  const now = new Date().toISOString();

  const statuses: CloseStatus[] = [];
  for (const ap of aps) {
    const status = deriveAccountStatus(accountFacts(ap, holds, batches, closePeriod));
    if (status !== ap.status) await store.update("account_periods", ap.id, { status, updated_at: now });
    if (included.has(ap.account_id)) statuses.push(status);
  }
  // An included account with no row for the month has not started.
  for (const id of included) if (!aps.some((ap) => ap.account_id === id)) statuses.push("not_started");

  const rollup = entity.is_excluded ? closePeriod.status : rollupStatus(statuses);
  if (rollup !== closePeriod.status) await store.update("close_periods", closePeriod.id, { status: rollup, updated_at: now });
}

/** Every account of a client, across its entities. Lets the classifier spot transfers and intercompany moves. */
export async function clientSiblings(store: Store, clientId: ID): Promise<SiblingAccount[]> {
  const entities = await store.list("entities", { where: { client_id: clientId } });
  const byId = new Map(entities.map((e) => [e.id, e]));
  const accounts = await store.list("accounts", { where: { entity_id: entities.map((e) => e.id) } });
  return accounts.map((a) => ({
    account_id: a.id,
    entity_id: a.entity_id,
    entity_short_name: byId.get(a.entity_id)?.short_name ?? "",
    account_name: a.name,
    account_mask: a.account_mask,
    account_type: a.account_type,
    qbo_account_name: a.qbo_account_name,
  }));
}
