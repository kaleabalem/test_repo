/**
 * The practice's own reminder digest. Pure functions.
 *
 * The digest is a plain text summary of what stands between today and a finished
 * close: overdue reconciliations, missing statements, client items that have gone
 * quiet, and every other blocker. It is built from the same blockers the Today
 * view shows, so the email can never disagree with the app. It goes to the
 * practice's own address only, never to a client.
 */

import type { Account, AppSettings, Client, Entity, ISODate } from "@/lib/db/types";
import type { Blocker } from "@/lib/engine/close";
import { clientSafe, formatDate, formatUsd, maskAccount, periodLabel, plural, truncate } from "@/lib/format";

/** Who a blocker is about, resolved from the registry so each digest line can name it. */
export interface DigestLabels {
  client_code?: string | null;
  entity_short_name?: string | null;
  account_name?: string | null;
  /** Last four digits only. */
  account_mask?: string | null;
}

export type DigestBlocker = Blocker & DigestLabels;

export interface DigestCounts {
  overdue: number;
  missing: number;
  unanswered: number;
  other: number;
  total: number;
}

export interface Digest {
  subject: string;
  body: string;
  counts: DigestCounts;
}

export interface DigestInput {
  blockers: DigestBlocker[];
  today: ISODate;
  practiceName: string;
  /** Client questions older than this many days are reported. */
  unansweredDays: number;
  appUrl: string;
}

/** Attach the client code, entity short name and masked account to each blocker. */
export function labelBlockers(
  blockers: Blocker[],
  registry: {
    clients: Pick<Client, "id" | "code">[];
    entities: Pick<Entity, "id" | "short_name">[];
    accounts: Pick<Account, "id" | "name" | "account_mask">[];
  },
): DigestBlocker[] {
  const clientById = new Map(registry.clients.map((c) => [c.id, c]));
  const entityById = new Map(registry.entities.map((e) => [e.id, e]));
  const accountById = new Map(registry.accounts.map((a) => [a.id, a]));
  return blockers.map((b) => {
    const account = b.account_id ? accountById.get(b.account_id) : undefined;
    return {
      ...b,
      client_code: clientById.get(b.client_id)?.code ?? null,
      entity_short_name: b.entity_id ? (entityById.get(b.entity_id)?.short_name ?? null) : null,
      account_name: account?.name ?? null,
      account_mask: account?.account_mask ?? null,
    };
  });
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function weekdayIndex(iso: ISODate): number {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Off never sends, daily sends every day, weekly sends on Mondays. */
export function shouldSendDigest(frequency: AppSettings["digest_frequency"], todayISO: ISODate): boolean {
  if (frequency === "daily") return true;
  if (frequency === "weekly") return weekdayIndex(todayISO) === 1;
  return false;
}

/** "[MV] MV Touring, Tour Card ...8830". Empty when the blocker carries no labels. */
function who(b: DigestBlocker): string {
  const parts: string[] = [];
  if (b.entity_short_name) parts.push(b.entity_short_name);
  if (b.account_name) parts.push(`${b.account_name}${b.account_mask ? ` ${maskAccount(b.account_mask)}` : ""}`);
  const code = b.client_code ? `[${b.client_code}]` : "";
  return [code, parts.join(", ")].filter(Boolean).join(" ");
}

/** "11 days overdue (was due Dec 10)", "due today (Dec 21)", "due in 2 days (Dec 23)". */
function lateness(b: Blocker, today: ISODate): string | null {
  if (b.days_left === null || b.due_on === null) return null;
  const due = formatDate(b.due_on, { year: b.due_on.slice(0, 4) !== today.slice(0, 4) });
  if (b.days_left < 0) return `${plural(-b.days_left, "day")} overdue (was due ${due})`;
  if (b.days_left === 0) return `due today (${due})`;
  return `due in ${plural(b.days_left, "day")} (${due})`;
}

function sentence(text: string): string {
  const t = text.trim();
  if (!t) return "";
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

/**
 * The blocker's title without the entity and account, which the line already
 * names up front. Falls back to the full title when the labels are not found in it.
 */
function what(b: DigestBlocker): string {
  let title = b.title;
  if (b.entity_short_name && b.account_name) {
    const label = `${b.entity_short_name} ${b.account_name} ${maskAccount(b.account_mask)}`.trim();
    title = title.replace(`: ${label}`, "");
  } else if (b.entity_short_name && title.endsWith(`: ${b.entity_short_name}`)) {
    title = title.slice(0, -`: ${b.entity_short_name}`.length);
  }
  return title;
}

function line(lead: string, rest: string[]): string {
  const text = rest.map(sentence).filter(Boolean).join(" ");
  return `- ${lead ? `${lead}: ` : ""}${text}`;
}

function overdueLine(b: DigestBlocker, today: ISODate): string {
  if (!who(b)) return line("", [b.title, b.detail]);
  const late = lateness(b, today) ?? "overdue";
  return line(who(b), [`${b.period ? `${periodLabel(b.period)} ` : ""}reconciliation is ${late}`, b.detail]);
}

function missingLine(b: DigestBlocker, today: ISODate): string {
  const late = lateness(b, today);
  const due = late ? `Reconciliation is ${late}` : "";
  if (!who(b)) return line("", [b.title, b.detail, due]);
  return line(who(b), [b.period ? periodLabel(b.period) : "", b.detail, due]);
}

function unansweredLine(b: DigestBlocker): string {
  return line(who(b), [
    b.title,
    b.amount_cents !== null ? `Amount ${formatUsd(b.amount_cents)}` : "",
    truncate(b.detail.replace(/\s+/g, " ").trim(), 160),
  ]);
}

/** Kinds whose title does not already say how late they are. */
const OTHER_WITH_DUE: Blocker["kind"][] = ["unexplained_variance", "holds_pending", "batch_unverified"];

function otherLine(b: DigestBlocker, today: ISODate): string {
  const late = OTHER_WITH_DUE.includes(b.kind) ? lateness(b, today) : null;
  return line(who(b), [
    what(b),
    b.kind === "package_due" ? b.detail : "",
    late ? `Reconciliation is ${late}` : "",
  ]);
}

function section(heading: string, lines: string[]): string {
  return [`${heading} (${lines.length})`, ...(lines.length > 0 ? lines : ["- None"])].join("\n");
}

/**
 * Build the digest email. Returns null when there is nothing to report, so no
 * empty email is ever sent.
 *
 * Each line names the client code, the entity, the masked account and how late
 * the item is. The text is redacted and dash-free before it is returned.
 */
export function buildDigest(input: DigestInput): Digest | null {
  const { today, unansweredDays } = input;
  const byUrgency = (a: DigestBlocker, b: DigestBlocker) =>
    (a.days_left ?? 9999) - (b.days_left ?? 9999) || who(a).localeCompare(who(b)) || a.title.localeCompare(b.title);

  const overdue = input.blockers.filter((b) => b.kind === "recon_overdue").sort(byUrgency);
  const missing = input.blockers.filter((b) => b.kind === "missing_statement").sort(byUrgency);
  // Only items that have been quiet for at least the reminder threshold belong under this heading.
  const unanswered = input.blockers
    .filter((b) => b.kind === "client_unanswered" && (b.days_left === null || -b.days_left >= unansweredDays))
    .sort(byUrgency);
  // Everything else keeps the order it arrived in: most urgent first.
  const other = input.blockers.filter(
    (b) => b.kind !== "recon_overdue" && b.kind !== "missing_statement" && b.kind !== "client_unanswered",
  );

  const counts: DigestCounts = {
    overdue: overdue.length,
    missing: missing.length,
    unanswered: unanswered.length,
    other: other.length,
    total: overdue.length + missing.length + unanswered.length + other.length,
  };
  if (counts.total === 0) return null;

  const practice = input.practiceName.trim() || "Practice";
  const subjectParts = [
    counts.overdue > 0 ? `${counts.overdue} overdue` : "",
    counts.missing > 0 ? plural(counts.missing, "missing statement") : "",
    counts.unanswered > 0 ? `${counts.unanswered} unanswered` : "",
    counts.other > 0 ? `${counts.other} other` : "",
  ].filter(Boolean);
  const subject = `${practice} close digest: ${subjectParts.join(", ")}`;

  const summary = [
    plural(counts.overdue, "overdue reconciliation"),
    plural(counts.missing, "missing statement"),
    plural(counts.unanswered, "unanswered client item"),
    plural(counts.other, "other blocker"),
  ].join(", ");

  const body = [
    `${practice} close digest`,
    `${WEEKDAYS[weekdayIndex(today)]}, ${formatDate(today, { year: true })}`,
    "",
    `${plural(counts.total, "open item")}: ${summary}.`,
    "",
    section(
      "OVERDUE RECONCILIATIONS",
      overdue.map((b) => overdueLine(b, today)),
    ),
    "",
    section(
      "MISSING STATEMENTS",
      missing.map((b) => missingLine(b, today)),
    ),
    "",
    section(`UNANSWERED CLIENT ITEMS OLDER THAN ${plural(unansweredDays, "DAY", "DAYS")}`, unanswered.map(unansweredLine)),
    "",
    section(
      "OTHER BLOCKERS",
      other.map((b) => otherLine(b, today)),
    ),
    "",
    `Open the close tracker: ${input.appUrl.replace(/\/+$/, "")}/close`,
  ].join("\n");

  return { subject: clientSafe(subject), body: clientSafe(body), counts };
}
