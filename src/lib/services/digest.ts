import "server-only";

import type { Store } from "@/lib/db";
import type { AppSettings, Client, ID, ISODate, Period } from "@/lib/db/types";
import { parseRecipients, sendApprovedEmail } from "@/lib/email";
import { buildBlockers } from "@/lib/engine/close";
import { buildDigest, labelBlockers, type Digest, type DigestBlocker, type DigestCounts } from "@/lib/engine/digest";
import { appUrl } from "@/lib/env";
import { addMonths, periodOf, todayISO } from "@/lib/format";

/** The approver recorded on digests sent by the daily schedule. */
export const SCHEDULED_DIGEST = "Scheduled digest";

/** The month the digest reports on: the last full calendar month in the practice's timezone. */
export function digestPeriod(settings: Pick<AppSettings, "timezone">, now: Date = new Date()): Period {
  return addMonths(periodOf(todayISO(settings.timezone, now)), -1);
}

/** The practice settings, read from the given store. Null when no settings row exists yet. */
export async function digestSettings(store: Store): Promise<AppSettings | null> {
  const rows = await store.list("app_settings", { limit: 1 });
  return rows[0] ?? null;
}

interface Gathered {
  clients: Client[];
  blockers: DigestBlocker[];
}

/**
 * Everything the digest needs, read from the given store. The scheduled run has
 * no user session, so this does not go through the request-scoped workspace
 * loaders. Archived clients, excluded entities and excluded or inactive accounts
 * are left out, the same way they are left out of every close.
 */
async function gather(store: Store, settings: AppSettings): Promise<Gathered> {
  const today = todayISO(settings.timezone);
  const period = digestPeriod(settings);

  const clients = (await store.list("clients", { orderBy: "name" })).filter((c) => !c.is_archived);
  if (clients.length === 0) return { clients, blockers: [] };
  const clientIds = clients.map((c) => c.id);

  const entities = (await store.list("entities", { where: { client_id: clientIds }, orderBy: "name" })).filter(
    (e) => !e.is_excluded,
  );
  if (entities.length === 0) return { clients, blockers: [] };
  const entityIds = entities.map((e) => e.id);
  const included = new Set<ID>(entityIds);

  const [allAccounts, accountPeriods, closePeriods, holds, batches, allQuestions, alerts] = await Promise.all([
    store.list("accounts", { where: { entity_id: entityIds }, orderBy: "name" }),
    store.list("account_periods", { where: { entity_id: entityIds, period } }),
    store.list("close_periods", { where: { entity_id: entityIds, period } }),
    store.list("hold_items", { where: { entity_id: entityIds, period } }),
    store.list("qbo_action_batches", { where: { entity_id: entityIds, period } }),
    store.list("open_questions", { where: { client_id: clientIds, audience: "client", status: "open" } }),
    store.list("hygiene_alerts", { where: { entity_id: entityIds, status: "open" } }),
  ]);
  const accounts = allAccounts.filter((a) => a.is_active && !a.is_excluded);
  const questions = allQuestions.filter((q) => included.has(q.entity_id));

  const blockers = buildBlockers({
    today,
    periods: [period],
    clients,
    entities,
    accounts,
    accountPeriods,
    closePeriods,
    holds,
    batches,
    questions,
    alerts,
    unansweredDays: settings.unanswered_days,
  });
  return { clients, blockers: labelBlockers(blockers, { clients, entities, accounts }) };
}

/**
 * Every blocker across all clients for the current close month, each labelled
 * with its client code, entity and masked account. Most urgent first.
 */
export async function collectBlockers(store: Store, settings: AppSettings): Promise<DigestBlocker[]> {
  return (await gather(store, settings)).blockers;
}

function digestFor(settings: AppSettings, blockers: DigestBlocker[]): Digest | null {
  return buildDigest({
    blockers,
    today: todayISO(settings.timezone),
    practiceName: settings.practice_name,
    unansweredDays: settings.unanswered_days,
    appUrl: appUrl(),
  });
}

export interface DigestPreview {
  settings: AppSettings;
  today: ISODate;
  /** The close month the digest reports on. */
  period: Period;
  /** Null when there is nothing to report today. */
  digest: Digest | null;
}

/** Today's digest exactly as it would be sent. Nothing is sent or stored. */
export async function previewDigest(store: Store): Promise<DigestPreview | null> {
  const settings = await digestSettings(store);
  if (!settings) return null;
  const { blockers } = await gather(store, settings);
  return {
    settings,
    today: todayISO(settings.timezone),
    period: digestPeriod(settings),
    digest: digestFor(settings, blockers),
  };
}

export interface DigestSendResult {
  /**
   * no_address: no digest address is set, nothing was sent.
   * nothing_to_report: no blockers today, nothing was sent.
   * sent, simulated, failed: what the email log recorded.
   */
  outcome: "no_address" | "nothing_to_report" | "sent" | "simulated" | "failed";
  counts: DigestCounts | null;
  to: string | null;
  emailLogId: ID | null;
  error: string | null;
}

const NOT_SENT = { counts: null, to: null, emailLogId: null, error: null } as const;

/** Every address on file for a client contact. The digest must never go to one of these. */
function clientAddresses(clients: Client[]): Set<string> {
  const all = clients.flatMap((c) => [c.primary_contact_email, c.manager_email, c.bookkeeper_email]);
  return new Set(parseRecipients(all.filter((e): e is string => Boolean(e))));
}

/**
 * Build today's digest and email it to the practice's own address.
 *
 * The only recipient is `settings.digest_email`. The digest lists blockers
 * across every client, so it is refused outright when that address belongs to
 * a client contact. `approvedBy` is the CPA who clicked "Send digest now", or
 * SCHEDULED_DIGEST for the daily schedule the CPA turned on in Settings.
 */
export async function sendDigest(store: Store, approvedBy: string): Promise<DigestSendResult> {
  const settings = await digestSettings(store);
  const [to, ...extra] = parseRecipients(settings?.digest_email);
  if (!settings || !to) return { outcome: "no_address", ...NOT_SENT };
  if (extra.length > 0) throw new Error("The digest goes to one address only. Set a single digest address in Settings.");

  // Check the address against every client on file, archived ones included.
  const everyClient = await store.list("clients");
  if (clientAddresses(everyClient).has(to)) {
    throw new Error(
      "The digest address belongs to a client contact. The digest covers every client and only goes to the practice's own address. Change it in Settings.",
    );
  }

  const { blockers } = await gather(store, settings);
  const digest = digestFor(settings, blockers);
  if (!digest) return { outcome: "nothing_to_report", ...NOT_SENT };

  const log = await sendApprovedEmail(store, approvedBy, {
    kind: "digest",
    client_id: null,
    to: [to],
    subject: digest.subject,
    body: digest.body,
  });
  return { outcome: log.status, counts: digest.counts, to, emailLogId: log.id, error: log.error };
}

/** True when the scheduled digest already went out on the given day, so a repeated cron call does not send it twice. */
export async function scheduledDigestSentOn(store: Store, day: ISODate, timezone: string): Promise<boolean> {
  const logs = await store.list("email_logs", {
    where: { kind: "digest", approved_by: SCHEDULED_DIGEST },
    orderBy: "sent_at",
    ascending: false,
    limit: 5,
  });
  return logs.some((l) => l.status !== "failed" && todayISO(timezone, new Date(l.sent_at)) === day);
}
