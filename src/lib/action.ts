import "server-only";

import { revalidatePath } from "next/cache";
import { unstable_rethrow } from "next/navigation";

import { requireUser, type SessionUser } from "@/lib/auth";
import { db, type Store } from "@/lib/db";

/** What every server action returns to the client. */
export type ActionResult<T = unknown> = { ok: true; message?: string; data?: T } | { ok: false; error: string };

export interface ActionContext {
  user: SessionUser;
  store: Store;
}

/**
 * Wrapper for every server action:
 *   1. requires a signed-in ZEMA user (server actions are public endpoints, so
 *      the check happens here and not only in the page that renders the button)
 *   2. opens the store for that user
 *   3. turns a thrown error into a message the UI can show
 *   4. refreshes every page's data afterwards
 *
 * Actions that change records also call `audit()` themselves.
 */
export async function runAction<T = unknown>(
  fn: (ctx: ActionContext) => Promise<{ message?: string; data?: T } | void>,
): Promise<ActionResult<T>> {
  const user = await requireUser();
  try {
    const store = await db();
    const res = await fn({ user, store });
    revalidatePath("/", "layout");
    return { ok: true, message: res?.message, data: res?.data };
  } catch (err) {
    unstable_rethrow(err);
    console.error("[action]", err);
    return { ok: false, error: err instanceof Error ? err.message : "Something went wrong." };
  }
}
