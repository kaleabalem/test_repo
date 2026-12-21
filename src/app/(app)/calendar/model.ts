/**
 * View model for the calendar. Pure functions, safe on server and client.
 *
 * The calendar shows two kinds of things:
 *   - close dates derived from the registry (statement closes, reconciliation
 *     deadlines, package dates), built by `buildCalendar`;
 *   - milestones the CPA keeps in `calendar_events` (tax, reporting, custom),
 *     with their recurrence expanded here.
 */

import { trackedFrom } from "@/app/(app)/close/model";
import type { Account, AccountPeriod, CalendarEvent, Client, ClosePeriod, Entity, ID, ISODate, Period } from "@/lib/db/types";
import { buildCalendar, type CalendarItem } from "@/lib/engine/close";
import {
  addDays,
  addMonths,
  daysBetween,
  formatDate,
  maskAccount,
  noEmDash,
  periodBounds,
  periodOf,
  statementCloseDate,
} from "@/lib/format";

export type MilestoneKind = CalendarEvent["kind"];
export type Recurrence = CalendarEvent["recurrence"];

export const MILESTONE_KINDS: MilestoneKind[] = ["tax", "reporting", "custom"];
export const RECURRENCES: Recurrence[] = ["none", "monthly", "quarterly", "annual"];

export const KIND_LABEL: Record<MilestoneKind, string> = { tax: "Tax", reporting: "Reporting", custom: "Custom" };
export const RECURRENCE_LABEL: Record<Recurrence, string> = {
  none: "Does not repeat",
  monthly: "Every month",
  quarterly: "Every quarter",
  annual: "Every year",
};

// ---------------------------------------------------------------- milestone input

export interface MilestoneInput {
  title: string;
  event_date: string;
  kind: MilestoneKind;
  recurrence: Recurrence;
  client_id: string | null;
  entity_id: string | null;
  notes: string | null;
}

export function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d && y >= 2000 && y <= 2100;
}

/**
 * Check and tidy what the milestone form sent. Throws a message the form can
 * show. Text is kept dash-free, like everything else the app stores.
 */
export function cleanMilestone(raw: MilestoneInput): MilestoneInput {
  const title = noEmDash(String(raw.title ?? "")).replace(/\s+/g, " ").trim();
  if (!title) throw new Error("Give the milestone a title.");
  if (title.length > 140) throw new Error("Keep the title under 140 characters.");
  if (!isValidDate(String(raw.event_date ?? ""))) throw new Error("Pick a valid date.");
  if (!MILESTONE_KINDS.includes(raw.kind)) throw new Error("Pick a kind: tax, reporting or custom.");
  if (!RECURRENCES.includes(raw.recurrence)) throw new Error("Pick how often the milestone repeats.");
  const notes = noEmDash(String(raw.notes ?? "")).trim();
  if (notes.length > 1000) throw new Error("Keep the notes under 1,000 characters.");
  return {
    title,
    event_date: raw.event_date,
    kind: raw.kind,
    recurrence: raw.recurrence,
    client_id: raw.client_id || null,
    entity_id: raw.entity_id || null,
    notes: notes || null,
  };
}

// ---------------------------------------------------------------- recurrence

export interface Occurrence {
  event: CalendarEvent;
  date: ISODate;
}

const STEP_MONTHS: Record<Recurrence, number> = { none: 0, monthly: 1, quarterly: 3, annual: 12 };

const monthIndex = (p: Period) => Number(p.slice(0, 4)) * 12 + Number(p.slice(5, 7)) - 1;

/**
 * Every date a milestone falls on between `from` and `to`, both inclusive.
 *
 * A repeating milestone starts on its own date and repeats forward on the same
 * day of the month. A day the month does not have (the 31st, Feb 29) moves to
 * the last day of that month. When two rows describe the same milestone on the
 * same date (a yearly row for 2026 and another for 2027, say) it is listed once,
 * preferring the row whose own date it is.
 */
export function expandMilestones(events: CalendarEvent[], from: ISODate, to: ISODate): Occurrence[] {
  const out: Occurrence[] = [];
  for (const event of events) {
    const step = STEP_MONTHS[event.recurrence] ?? 0;
    if (step === 0) {
      if (event.event_date >= from && event.event_date <= to) out.push({ event, date: event.event_date });
      continue;
    }
    const base = periodOf(event.event_date);
    const day = Number(event.event_date.slice(8, 10));
    const gap = monthIndex(periodOf(from)) - monthIndex(base);
    let k = gap <= 0 ? 0 : Math.ceil(gap / step);
    for (; ; k++) {
      const period = addMonths(base, k * step);
      if (period > periodOf(to)) break;
      const date = statementCloseDate(period, day);
      if (date >= from && date <= to && date >= event.event_date) out.push({ event, date });
    }
  }

  const seen = new Map<string, Occurrence>();
  for (const occ of out) {
    const e = occ.event;
    const key = [e.kind, e.title.trim().toLowerCase(), e.client_id ?? "", e.entity_id ?? "", occ.date].join("|");
    const kept = seen.get(key);
    if (!kept || (kept.event.event_date !== occ.date && e.event_date === occ.date)) seen.set(key, occ);
  }
  return [...seen.values()].sort((a, b) => a.date.localeCompare(b.date) || a.event.title.localeCompare(b.event.title));
}

/** Milestones the scope can see: practice-wide ones, and those of the clients and entities in scope. */
export function eventsInScope(events: CalendarEvent[], clientIds: Set<ID>, entityIds: Set<ID>): CalendarEvent[] {
  return events.filter((ev) => {
    if (ev.entity_id) return entityIds.has(ev.entity_id);
    if (ev.client_id) return clientIds.has(ev.client_id);
    return true;
  });
}

// ---------------------------------------------------------------- entries

/**
 * done      emerald: statement in, reconciliation verified, package sent
 * overdue   coral: the date has passed and it is not done
 * soon      amber: due today or within three days
 * waiting   neutral: the statement closed in the last few days and the bank may not have published it yet
 * scheduled neutral: further out
 * milestone neutral card with its own icon: tax, reporting and custom dates
 */
export type EntryState = "done" | "overdue" | "soon" | "waiting" | "scheduled" | "milestone";

export interface CalendarEntry {
  id: string;
  date: ISODate;
  kind: CalendarItem["kind"];
  /** Full wording, for the list and tooltips. */
  title: string;
  /** Compact wording for a chip in the month grid. */
  short: string;
  clientCode: string | null;
  state: EntryState;
  stateLabel: string;
  /** Where the item is resolved. Null for milestones, which open their own form. */
  href: string | null;
  action: string | null;
  /** The close month the item belongs to, so a click can put it in scope. */
  period: Period | null;
  /** The calendar_events row behind a milestone. */
  eventId: ID | null;
  recurrence: Recurrence | null;
  notes: string | null;
}

/** Days after a statement closes before a missing statement counts as late. Matches the blocker rule. */
const STATEMENT_GRACE_DAYS = 3;
const SOON_DAYS = 3;

export function entryState(item: Pick<CalendarItem, "kind" | "date" | "done">, today: ISODate): EntryState {
  if (item.kind === "tax" || item.kind === "reporting" || item.kind === "custom") return "milestone";
  if (item.done) return "done";
  const days = daysBetween(today, item.date);
  if (days < 0) return item.kind === "statement_close" && -days < STATEMENT_GRACE_DAYS ? "waiting" : "overdue";
  return days <= SOON_DAYS ? "soon" : "scheduled";
}

function relative(days: number): string {
  if (days === 0) return "Today";
  if (days === 1) return "Tomorrow";
  return `In ${days}d`;
}

function stateLabel(kind: CalendarItem["kind"], state: EntryState, date: ISODate, today: ISODate): string {
  const days = daysBetween(today, date);
  switch (state) {
    case "done":
      return kind === "statement_close" ? "Uploaded" : kind === "recon_due" ? "Reconciled" : "Sent";
    case "overdue":
      return kind === "statement_close" ? `Missing ${-days}d` : `${-days}d late`;
    case "waiting":
      return "Awaiting statement";
    case "milestone":
      return days < 0 ? "" : relative(days);
    default:
      return relative(days);
  }
}

export interface EntriesInput {
  /** Inclusive date range to return. */
  from: ISODate;
  to: ISODate;
  today: ISODate;
  clients: Client[];
  /** Included entities and accounts only: excluded ones have no close dates. */
  entities: Entity[];
  accounts: Account[];
  accountPeriods: AccountPeriod[];
  closePeriods: ClosePeriod[];
  /** Milestones already narrowed to the scope. */
  events: CalendarEvent[];
}

const STATE_ORDER: Record<EntryState, number> = { overdue: 0, soon: 1, waiting: 2, scheduled: 3, milestone: 4, done: 5 };
const KIND_ORDER: Record<CalendarItem["kind"], number> = {
  package_due: 0,
  recon_due: 1,
  tax: 2,
  reporting: 3,
  custom: 4,
  statement_close: 5,
};

/** Everything on the calendar between two dates: what needs attention first within each day. */
export function buildEntries(input: EntriesInput): CalendarEntry[] {
  const { from, to, today } = input;
  const clientById = new Map(input.clients.map((c) => [c.id, c]));
  const entityById = new Map(input.entities.map((e) => [e.id, e]));
  const accountById = new Map(input.accounts.map((a) => [a.id, a]));
  const apByKey = new Map(input.accountPeriods.map((ap) => [`${ap.account_id}:${ap.period}`, ap]));
  const cpKeys = new Set(input.closePeriods.map((cp) => `${cp.entity_id}:${cp.period}`));
  const firstTracked = trackedFrom(input.accounts, input.accountPeriods);

  // A reconciliation or package date can fall well after its month, so look back far enough to catch it.
  const maxDueDays = input.entities.reduce((max, e) => Math.max(max, e.recon_due_days), 0);
  const lookBack = 2 + Math.ceil(maxDueDays / 28);
  const firstPeriod = addMonths(periodOf(from), -lookBack);
  const lastPeriod = periodOf(to);
  const periods: Period[] = [];
  for (let p = firstPeriod; p <= lastPeriod; p = addMonths(p, 1)) periods.push(p);

  const tracked = (accountId: ID, period: Period) => period >= (firstTracked.get(accountId) ?? period);
  const entityTracked = (entityId: ID, period: Period) =>
    cpKeys.has(`${entityId}:${period}`) || input.accounts.some((a) => a.entity_id === entityId && tracked(a.id, period));

  const entries: CalendarEntry[] = [];

  const items = buildCalendar({
    periods,
    entities: input.entities,
    accounts: input.accounts,
    accountPeriods: input.accountPeriods,
    closePeriods: input.closePeriods,
  });
  for (const item of items) {
    if (item.date < from || item.date > to || !item.period || !item.entity_id) continue;
    const entity = entityById.get(item.entity_id);
    if (!entity) continue;
    const account = item.account_id ? accountById.get(item.account_id) : undefined;
    // Months before an account (or entity) was tracked are not part of any close.
    if (account ? !tracked(account.id, item.period) : !entityTracked(entity.id, item.period)) continue;

    const ap = account ? apByKey.get(`${account.id}:${item.period}`) : undefined;
    const state = entryState(item, today);
    let href: string;
    let action: string;
    if (item.kind === "package_due") {
      href = "/packages";
      action = "Open packages";
    } else if (!ap || ap.status === "not_started") {
      href = `/vault?period=${item.period}`;
      action = "Upload statement";
    } else if (item.kind === "recon_due" && ap.status === "approved_for_qbo") {
      href = "/runner";
      action = "Open runner";
    } else {
      href = `/tieout/${ap.id}`;
      action = "Open tie-out";
    }

    entries.push({
      id: item.id,
      date: item.date,
      kind: item.kind,
      title: item.title,
      short: account ? `${entity.short_name} ${maskAccount(account.account_mask)}` : `${entity.short_name} package`,
      clientCode: clientById.get(entity.client_id)?.code ?? null,
      state,
      stateLabel: stateLabel(item.kind, state, item.date, today),
      href,
      action,
      period: item.period,
      eventId: null,
      recurrence: null,
      notes: null,
    });
  }

  for (const occ of expandMilestones(input.events, from, to)) {
    const ev = occ.event;
    const clientId = ev.client_id ?? (ev.entity_id ? entityById.get(ev.entity_id)?.client_id : null) ?? null;
    entries.push({
      id: `ms:${ev.id}:${occ.date}`,
      date: occ.date,
      kind: ev.kind,
      title: ev.title,
      short: ev.title,
      clientCode: clientId ? (clientById.get(clientId)?.code ?? null) : null,
      state: "milestone",
      stateLabel: stateLabel(ev.kind, "milestone", occ.date, today),
      href: null,
      action: null,
      period: null,
      eventId: ev.id,
      recurrence: ev.recurrence,
      notes: ev.notes,
    });
  }

  return entries.sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      STATE_ORDER[a.state] - STATE_ORDER[b.state] ||
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
      a.title.localeCompare(b.title),
  );
}

// ---------------------------------------------------------------- month grid

function weekday(iso: ISODate): number {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** The weeks of a month grid, Sunday first, padded with the days of the months on either side. */
export function monthWeeks(month: Period): ISODate[][] {
  const { start, end } = periodBounds(month);
  const first = addDays(start, -weekday(start));
  const last = addDays(end, 6 - weekday(end));
  const weeks: ISODate[][] = [];
  for (let day = first; day <= last; day = addDays(day, 7)) {
    weeks.push(Array.from({ length: 7 }, (_, i) => addDays(day, i)));
  }
  return weeks;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "Mon, Dec 21" */
export function dayLabel(iso: ISODate, opts: { year?: boolean } = {}): string {
  return `${WEEKDAYS[weekday(iso)]}, ${formatDate(iso, opts)}`;
}

/** "America/New_York (EST)" */
export function timezoneLabel(timezone: string, now: Date = new Date()): string {
  try {
    const part = new Intl.DateTimeFormat("en-US", { timeZone: timezone, timeZoneName: "short" })
      .formatToParts(now)
      .find((p) => p.type === "timeZoneName");
    return part ? `${timezone} (${part.value})` : timezone;
  } catch {
    return timezone;
  }
}
