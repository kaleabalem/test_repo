"use server";

import { runAction, type ActionResult } from "@/lib/action";
import { getScope, writeScope } from "@/lib/scope";
import {
  createAccount,
  createClient,
  createEntity,
  setClientArchived,
  updateAccount,
  updateClient,
  updateEntity,
  type AccountInput,
  type ClientInput,
  type EntityInput,
} from "@/lib/services/registry";

/**
 * Registry mutations. Each one validates on the server (in the registry
 * service), writes an audit entry and, where close facts change, refreshes the
 * close status for the month in scope (the same month `loadWorkspace()` reports).
 */

export async function createClientAction(input: ClientInput): Promise<ActionResult<{ id: string }>> {
  return runAction(async ({ store, user }) => {
    const { client, message } = await createClient(store, user, input);
    return { message, data: { id: client.id } };
  });
}

export async function updateClientAction(clientId: string, input: ClientInput): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const { message } = await updateClient(store, user, clientId, input);
    return { message };
  });
}

export async function setClientArchivedAction(clientId: string, archived: boolean): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const { message } = await setClientArchived(store, user, clientId, archived === true);
    // An archived client leaves the switcher, so the app goes back to all clients.
    if (archived === true) {
      const scope = await getScope();
      if (scope.clientId === clientId) await writeScope({ clientId: null, period: scope.period });
    }
    return { message };
  });
}

export async function createEntityAction(clientId: string, input: EntityInput): Promise<ActionResult<{ id: string }>> {
  return runAction(async ({ store, user }) => {
    const { entity, message } = await createEntity(store, user, clientId, input);
    return { message, data: { id: entity.id } };
  });
}

export async function updateEntityAction(entityId: string, input: EntityInput): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const { period } = await getScope();
    const { message } = await updateEntity(store, user, entityId, input, period);
    return { message };
  });
}

export async function createAccountAction(entityId: string, input: AccountInput): Promise<ActionResult<{ id: string }>> {
  return runAction(async ({ store, user }) => {
    const { period } = await getScope();
    const { account, message } = await createAccount(store, user, entityId, input, period);
    return { message, data: { id: account.id } };
  });
}

export async function updateAccountAction(accountId: string, input: AccountInput): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const { period } = await getScope();
    const { message } = await updateAccount(store, user, accountId, input, period);
    return { message };
  });
}
