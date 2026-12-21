import "server-only";

import { cache } from "react";

import { db } from "@/lib/db";
import type { Account, AppSettings, Client, Entity, ID } from "@/lib/db/types";
import { getScope, type Scope } from "@/lib/scope";

/**
 * Request-scoped loaders shared by every page. Each is memoized with React
 * `cache`, so a layout and its page read the registry once per request.
 */

export interface Registry {
  clients: Client[];
  entities: Entity[];
  accounts: Account[];
  clientById: Map<ID, Client>;
  entityById: Map<ID, Entity>;
  accountById: Map<ID, Account>;
}

export const loadRegistry = cache(async (): Promise<Registry> => {
  const store = await db();
  const [clients, entities, accounts] = await Promise.all([
    store.list("clients", { orderBy: "name" }),
    store.list("entities", { orderBy: "name" }),
    store.list("accounts", { orderBy: "name" }),
  ]);
  return {
    clients,
    entities,
    accounts,
    clientById: new Map(clients.map((c) => [c.id, c])),
    entityById: new Map(entities.map((e) => [e.id, e])),
    accountById: new Map(accounts.map((a) => [a.id, a])),
  };
});

export const loadSettings = cache(async (): Promise<AppSettings> => {
  const store = await db();
  const rows = await store.list("app_settings", { limit: 1 });
  if (rows[0]) return rows[0];
  const [created] = await store.insert("app_settings", [{}]);
  return created;
});

export interface Workspace {
  scope: Scope;
  settings: AppSettings;
  registry: Registry;
  /** The selected client, or null when viewing all clients. */
  client: Client | null;
  /** Active clients in scope. */
  clients: Client[];
  /** Every entity in scope, including excluded ones (shown, flagged, never swept in). */
  entities: Entity[];
  /** Entities that take part in closes: not excluded. */
  includedEntities: Entity[];
  accounts: Account[];
  /** Active accounts of included entities that are not themselves excluded. */
  includedAccounts: Account[];
  /** Ids of included entities, for filtering transactional tables. */
  entityIds: ID[];
  /** True when any client in scope has the music and touring modules on. */
  musicEnabled: boolean;
}

/** The registry narrowed to the client and month chosen in the top bar. */
export const loadWorkspace = cache(async (): Promise<Workspace> => {
  const [scope, registry, settings] = await Promise.all([getScope(), loadRegistry(), loadSettings()]);
  const client = scope.clientId ? (registry.clientById.get(scope.clientId) ?? null) : null;
  const effective: Scope = { clientId: client?.id ?? null, period: scope.period };
  const clients = (client ? [client] : registry.clients).filter((c) => !c.is_archived);
  const clientIds = new Set(clients.map((c) => c.id));
  const entities = registry.entities.filter((e) => clientIds.has(e.client_id));
  const includedEntities = entities.filter((e) => !e.is_excluded);
  const allEntityIds = new Set(entities.map((e) => e.id));
  const includedIds = new Set(includedEntities.map((e) => e.id));
  const accounts = registry.accounts.filter((a) => allEntityIds.has(a.entity_id));
  const includedAccounts = accounts.filter((a) => includedIds.has(a.entity_id) && !a.is_excluded && a.is_active);
  return {
    scope: effective,
    settings,
    registry,
    client,
    clients,
    entities,
    includedEntities,
    accounts,
    includedAccounts,
    entityIds: [...includedIds],
    musicEnabled: clients.some((c) => c.music_modules_enabled),
  };
});

/** "MV Music Operating Checking ...4471" */
export function accountLabel(registry: Registry, accountId: ID): string {
  const a = registry.accountById.get(accountId);
  if (!a) return "Unknown account";
  const e = registry.entityById.get(a.entity_id);
  return `${e ? `${e.short_name} ` : ""}${a.name} ...${a.account_mask}`;
}
