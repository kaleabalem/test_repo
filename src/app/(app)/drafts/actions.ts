"use server";

import { runAction } from "@/lib/action";
import { plural } from "@/lib/format";
import { saveDraft } from "@/lib/services/drafts";

/**
 * Freeze the current categorization of one entity and month as the next draft.
 * The service writes the snapshot, its lines, the change log against the
 * previous draft and the audit entry. Earlier drafts are never touched.
 */
export async function saveDraftAction(entityId: string, period: string, label: string) {
  return runAction(async ({ store, user }) => {
    if (typeof entityId !== "string" || !entityId) throw new Error("Choose an entity first.");
    if (typeof period !== "string") throw new Error("That is not a valid month.");
    const { snapshot, previous, changes } = await saveDraft(store, user, entityId, period, typeof label === "string" ? label : "");
    const against = previous
      ? `${plural(changes.length, "line")} changed since Draft ${previous.draft_no}`
      : "nothing to compare against yet";
    return {
      message: `Saved Draft ${snapshot.draft_no}: ${plural(snapshot.line_count, "line")}, ${against}.`,
      data: { draftNo: snapshot.draft_no },
    };
  });
}
