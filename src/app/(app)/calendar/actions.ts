"use server";

import { runAction, type ActionResult } from "@/lib/action";
import { audit } from "@/lib/audit";
import type { Store } from "@/lib/db";
import type { CalendarEvent } from "@/lib/db/types";
import { formatDate, plural } from "@/lib/format";
import { sendDigest } from "@/lib/services/digest";

import { cleanMilestone, KIND_LABEL, RECURRENCE_LABEL, type MilestoneInput } from "./model";

/**
 * Check that the client and entity exist and belong together, and return the
 * row to store. A milestone tied to an entity always carries that entity's
 * client, so it can never show up under the wrong client.
 */
async function resolveMilestone(store: Store, raw: MilestoneInput): Promise<MilestoneInput> {
  const input = cleanMilestone(raw);
  if (input.entity_id) {
    const entity = await store.get("entities", input.entity_id);
    if (!entity) throw new Error("That entity could not be found.");
    if (input.client_id && input.client_id !== entity.client_id) {
      throw new Error("That entity belongs to a different client.");
    }
    input.client_id = entity.client_id;
  }
  if (input.client_id) {
    const client = await store.get("clients", input.client_id);
    if (!client) throw new Error("That client could not be found.");
  }
  return input;
}

function describe(m: Pick<CalendarEvent, "title" | "event_date" | "kind" | "recurrence">): string {
  const repeats = m.recurrence === "none" ? "" : `, ${RECURRENCE_LABEL[m.recurrence].toLowerCase()}`;
  return `"${m.title}" on ${formatDate(m.event_date, { year: true })} (${KIND_LABEL[m.kind].toLowerCase()}${repeats})`;
}

export async function createMilestoneAction(raw: MilestoneInput): Promise<ActionResult<{ id: string }>> {
  return runAction(async ({ user, store }) => {
    const input = await resolveMilestone(store, raw);
    const [created] = await store.insert("calendar_events", [input]);
    await audit(store, user, {
      action: "calendar.create",
      subject_type: "calendar_event",
      subject_id: created.id,
      client_id: created.client_id,
      entity_id: created.entity_id,
      summary: `Added milestone ${describe(created)}`,
      detail: { ...input },
    });
    return { message: "Milestone added.", data: { id: created.id } };
  });
}

export async function updateMilestoneAction(id: string, raw: MilestoneInput): Promise<ActionResult> {
  return runAction(async ({ user, store }) => {
    const before = await store.get("calendar_events", id);
    if (!before) throw new Error("That milestone could not be found.");
    const input = await resolveMilestone(store, raw);
    // Tax and reporting milestones can be edited but not removed, so they cannot be turned into a removable note either.
    if (before.kind !== "custom" && input.kind === "custom") {
      throw new Error("A tax or reporting milestone cannot be changed to a custom one.");
    }
    const after = await store.update("calendar_events", id, input);
    await audit(store, user, {
      action: "calendar.update",
      subject_type: "calendar_event",
      subject_id: id,
      client_id: after.client_id,
      entity_id: after.entity_id,
      summary: `Edited milestone ${describe(after)}`,
      detail: {
        before: {
          title: before.title,
          event_date: before.event_date,
          kind: before.kind,
          recurrence: before.recurrence,
          client_id: before.client_id,
          entity_id: before.entity_id,
          notes: before.notes,
        },
        after: { ...input },
      },
    });
    return { message: "Milestone saved." };
  });
}

/**
 * Remove a custom milestone. It is the CPA's own note, not source data, so it
 * may be deleted. Tax and reporting milestones stay: they can only be edited.
 */
export async function removeMilestoneAction(id: string): Promise<ActionResult> {
  return runAction(async ({ user, store }) => {
    const row = await store.get("calendar_events", id);
    if (!row) throw new Error("That milestone could not be found.");
    if (row.kind !== "custom") {
      throw new Error("Tax and reporting milestones can be edited but not removed.");
    }
    await store.remove("calendar_events", { id });
    await audit(store, user, {
      action: "calendar.remove",
      subject_type: "calendar_event",
      subject_id: id,
      client_id: row.client_id,
      entity_id: row.entity_id,
      summary: `Removed custom milestone ${describe(row)}`,
      detail: {
        title: row.title,
        event_date: row.event_date,
        kind: row.kind,
        recurrence: row.recurrence,
        client_id: row.client_id,
        entity_id: row.entity_id,
        notes: row.notes,
      },
    });
    return { message: "Milestone removed." };
  });
}

/**
 * Send today's digest now. The click is the CPA's approval. The digest goes
 * only to the practice's own address from Settings, never to a client.
 */
export async function sendDigestAction(): Promise<ActionResult<{ outcome: string }>> {
  return runAction<{ outcome: string }>(async ({ user, store }) => {
    const result = await sendDigest(store, user.name);
    if (result.outcome === "no_address") throw new Error("Set the digest address in Settings first.");
    if (result.outcome === "nothing_to_report") {
      return { message: "Nothing to report today, so no digest was sent.", data: { outcome: result.outcome } };
    }

    const items = plural(result.counts?.total ?? 0, "open item");
    await audit(store, user, {
      action: "digest.send",
      subject_type: "email_log",
      subject_id: result.emailLogId,
      summary:
        result.outcome === "failed"
          ? `Digest to ${result.to} failed at the email provider (${items})`
          : result.outcome === "simulated"
            ? `Digest recorded as simulated for ${result.to} (${items}). No email provider is configured, so nothing was sent`
            : `Sent the digest to ${result.to} (${items})`,
      detail: { status: result.outcome, to: result.to, counts: result.counts, error: result.error },
    });

    if (result.outcome === "failed") {
      throw new Error(`The email provider did not accept the digest${result.error ? `: ${result.error}` : "."}`);
    }
    return {
      message:
        result.outcome === "simulated"
          ? `Digest recorded as simulated (${items}). No email provider is configured, so nothing was sent.`
          : `Digest sent to ${result.to} (${items}).`,
      data: { outcome: result.outcome },
    };
  });
}
