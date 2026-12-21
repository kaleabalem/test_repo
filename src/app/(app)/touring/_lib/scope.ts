import "server-only";

import { cache } from "react";

import { loadWorkspace, type Workspace } from "@/lib/data";
import type { Account, Client, Entity, ID } from "@/lib/db/types";

export interface TouringScope {
  ws: Workspace;
  /** True when at least one client in scope has the modules turned on. */
  enabled: boolean;
  /** Clients in scope with the modules on. */
  clients: Client[];
  /** Their entities that take part in closes. Excluded entities are never worked here. */
  entities: Entity[];
  entityIds: ID[];
  /** Active, included accounts of those entities. */
  accounts: Account[];
  /** "Vance Touring LLC", with the client code added when several clients are in scope. */
  entityTitle: (entity: Entity) => string;
}

/**
 * The scope chosen in the top bar, narrowed to clients that have the music and
 * touring modules on. Standard business clients never appear on these pages.
 */
export const loadTouringScope = cache(async (): Promise<TouringScope> => {
  const ws = await loadWorkspace();
  const clients = ws.clients.filter((c) => c.music_modules_enabled);
  const clientIds = new Set(clients.map((c) => c.id));
  const entities = ws.includedEntities.filter((e) => clientIds.has(e.client_id));
  const entityIds = entities.map((e) => e.id);
  const idSet = new Set(entityIds);
  const accounts = ws.includedAccounts.filter((a) => idSet.has(a.entity_id));
  const codeOf = new Map(clients.map((c) => [c.id, c.code]));
  return {
    ws,
    enabled: ws.musicEnabled && clients.length > 0,
    clients,
    entities,
    entityIds,
    accounts,
    entityTitle: (entity) => (clients.length > 1 ? `${entity.name} · ${codeOf.get(entity.client_id) ?? ""}` : entity.name),
  };
});
