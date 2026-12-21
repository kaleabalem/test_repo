/**
 * Monthly close status, deadlines and blockers. Pure functions.
 *
 * Status is always derived from facts (a statement exists, the tie-out ran, holds
 * are cleared, QBO shows $0.00, the package went out). It is never set by hand, so
 * the matrix cannot drift from reality.
 */

import type {
  Account,
  AccountPeriod,
  Client,
  ClosePeriod,
  CloseStatus,
  Entity,
  HoldItem,
  HygieneAlert,
  ID,
  ISODate,
  OpenQuestion,
  Period,
  QboActionBatch,
} from "@/lib/db/types";
import { CLOSE_STATUSES } from "@/lib/db/types";
import {
  addDays,
  addMonths,
  daysBetween,
  formatUsd,
  isoDate,
  maskAccount,
  periodLabel,
  plural,
  statementCloseDate,
} from "@/lib/format";

export const STATUS_LABEL: Record<CloseStatus, string> = {
  not_started: "Not Started",
  statements_uploaded: "Statements Uploaded",
  tied_out: "Tied Out / Holds Pending",
  approved_for_qbo: "Approved for QBO",
  reconciled: "Reconciled ($0.00)",
  package_sent: "Package Sent",
};

export const STATUS_SHORT: Record<CloseStatus, string> = {
  not_started: "Not started",
  statements_uploaded: "Uploaded",
  tied_out: "Holds",
  approved_for_qbo: "Approved",
  reconciled: "$0.00",
  package_sent: "Sent",
};

export const statusRank = (s: CloseStatus): number => CLOSE_STATUSES.indexOf(s);

/** Holds that still need the CPA: undecided, or waiting on an answer. */
export const HOLD_PENDING: HoldItem["status"][] = ["open", "client_question", "internal_question"];

export interface AccountFacts {
  hasStatement: boolean;
  tieoutRun: boolean;
  /** Holds not yet approved, batched or posted. */
  pendingHolds: number;
  /** Batches approved but not yet verified in QBO. */
  unverifiedBatches: number;
  reconVerified: boolean;
  packageSent: boolean;
}

export function deriveAccountStatus(f: AccountFacts): CloseStatus {
  if (f.packageSent && f.reconVerified) return "package_sent";
  if (f.reconVerified) return "reconciled";
  if (f.tieoutRun && f.pendingHolds === 0) return "approved_for_qbo";
  if (f.tieoutRun) return "tied_out";
  if (f.hasStatement) return "statements_uploaded";
  return "not_started";
}

export function accountFacts(
  ap: AccountPeriod,
  holds: Pick<HoldItem, "account_id" | "period" | "status">[],
  batches: Pick<QboActionBatch, "account_id" | "period" | "status">[],
  closePeriod: Pick<ClosePeriod, "package_sent_at"> | null | undefined,
): AccountFacts {
  const mine = <T extends { account_id: ID; period: Period }>(rows: T[]) =>
    rows.filter((r) => r.account_id === ap.account_id && r.period === ap.period);
  return {
    hasStatement: ap.statement_document_id !== null || ap.ending_balance_cents !== null,
    tieoutRun: ap.tieout_run_at !== null,
    pendingHolds: mine(holds).filter((h) => HOLD_PENDING.includes(h.status)).length,
    unverifiedBatches: mine(batches).filter((b) => b.status === "approved" || b.status === "in_progress").length,
    reconVerified: ap.recon_status === "verified",
    packageSent: Boolean(closePeriod?.package_sent_at),
  };
}

/** An entity (or client) is only as far along as its least advanced included account. */
export function rollupStatus(statuses: CloseStatus[]): CloseStatus {
  if (statuses.length === 0) return "not_started";
  return statuses.reduce((min, s) => (statusRank(s) < statusRank(min) ? s : min));
}

// ---------------------------------------------------------------- deadlines

export function reconDueOn(period: Period, account: Pick<Account, "statement_close_day">, entity: Pick<Entity, "recon_due_days">): ISODate {
  return addDays(statementCloseDate(period, account.statement_close_day), entity.recon_due_days);
}

export function packageDueOn(period: Period, entity: Pick<Entity, "package_due_day">): ISODate {
  const next = addMonths(period, 1);
  const [y, m] = next.split("-").map(Number);
  return isoDate(y, m, Math.min(entity.package_due_day, 28));
}

// ---------------------------------------------------------------- blockers

export type BlockerKind =
  | "feed_error"
  | "unexplained_variance"
  | "recon_overdue"
  | "missing_statement"
  | "holds_pending"
  | "batch_unverified"
  | "client_unanswered"
  | "hygiene"
  | "drift"
  | "package_due";

export interface Blocker {
  id: string;
  kind: BlockerKind;
  severity: "critical" | "warn" | "info";
  title: string;
  detail: string;
  client_id: ID;
  entity_id: ID | null;
  account_id: ID | null;
  period: Period | null;
  due_on: ISODate | null;
  /** Negative means overdue by that many days. */
  days_left: number | null;
  amount_cents: number | null;
  href: string;
  action: string;
}

export interface BlockerInput {
  today: ISODate;
  periods: Period[];
  clients: Client[];
  entities: Entity[];
  accounts: Account[];
  accountPeriods: AccountPeriod[];
  closePeriods: ClosePeriod[];
  holds: HoldItem[];
  batches: QboActionBatch[];
  questions: OpenQuestion[];
  alerts: HygieneAlert[];
  unansweredDays: number;
}

const SEVERITY_RANK = { critical: 0, warn: 1, info: 2 } as const;

/**
 * Everything standing between today and a finished close, most urgent first.
 * Powers the Today view, the in-app alert count and the digest email.
 */
export function buildBlockers(input: BlockerInput): Blocker[] {
  const { today } = input;
  const out: Blocker[] = [];
  const entityById = new Map(input.entities.map((e) => [e.id, e]));
  const clientById = new Map(input.clients.map((c) => [c.id, c]));
  const accountById = new Map(input.accounts.map((a) => [a.id, a]));
  const apKey = (accountId: ID, period: Period) => `${accountId}:${period}`;
  const apByKey = new Map(input.accountPeriods.map((ap) => [apKey(ap.account_id, ap.period), ap]));
  const cpByKey = new Map(input.closePeriods.map((cp) => [`${cp.entity_id}:${cp.period}`, cp]));

  const included = input.accounts.filter((a) => {
    const e = entityById.get(a.entity_id);
    return a.is_active && !a.is_excluded && e && !e.is_excluded && clientById.has(e.client_id);
  });
  const label = (a: Account) => {
    const e = entityById.get(a.entity_id)!;
    return `${e.short_name} ${a.name} ${maskAccount(a.account_mask)}`;
  };

  for (const a of included) {
    const e = entityById.get(a.entity_id)!;

    if (a.feed_status === "error" || a.feed_status === "disconnected") {
      out.push({
        id: `feed:${a.id}`,
        kind: "feed_error",
        severity: "critical",
        title: `Bank feed ${a.feed_status === "error" ? `error${a.feed_error_code ? ` ${a.feed_error_code}` : ""}` : "disconnected"}: ${label(a)}`,
        detail: "New bank lines are not reaching For Review. Repair the connection in QBO before the next tie-out.",
        client_id: e.client_id,
        entity_id: e.id,
        account_id: a.id,
        period: null,
        due_on: null,
        days_left: null,
        amount_cents: null,
        href: `/clients/${e.client_id}`,
        action: "Open account",
      });
    }

    for (const period of input.periods) {
      const ap = apByKey.get(apKey(a.id, period));
      const closeDate = statementCloseDate(period, a.statement_close_day);
      if (closeDate > today) continue; // statement has not closed yet
      const due = ap?.recon_due_on ?? reconDueOn(period, a, e);
      const daysLeft = daysBetween(today, due);
      const facts = ap
        ? accountFacts(ap, input.holds, input.batches, cpByKey.get(`${e.id}:${period}`))
        : null;
      const common = {
        client_id: e.client_id,
        entity_id: e.id,
        account_id: a.id,
        period,
        due_on: due,
        days_left: daysLeft,
      };

      if (!facts || !facts.hasStatement) {
        // Give the bank a few days to publish before nagging.
        if (daysBetween(closeDate, today) >= 3) {
          out.push({
            ...common,
            id: `stmt:${a.id}:${period}`,
            kind: "missing_statement",
            severity: daysLeft < 0 ? "critical" : "warn",
            title: `Statement missing: ${label(a)}, ${periodLabel(period)}`,
            detail: `The statement closed ${plural(Math.abs(daysBetween(closeDate, today)), "day")} ago and has not been uploaded.`,
            amount_cents: null,
            href: `/vault?period=${period}`,
            action: "Upload statement",
          });
        }
        continue;
      }
      if (facts.reconVerified) continue;

      if (ap && ap.tieout_run_at && ap.unexplained_cents !== null && ap.unexplained_cents !== 0) {
        out.push({
          ...common,
          id: `var:${ap.id}`,
          kind: "unexplained_variance",
          severity: "critical",
          title: `Unexplained ${formatUsd(ap.unexplained_cents)}: ${label(a)}, ${periodLabel(period)}`,
          detail: "The statement does not tie to QBO after every cited item. Find the cause. Do not plug it.",
          amount_cents: ap.unexplained_cents,
          href: `/tieout/${ap.id}`,
          action: "Open tie-out",
        });
      }

      if (daysLeft < 0) {
        out.push({
          ...common,
          id: `overdue:${a.id}:${period}`,
          kind: "recon_overdue",
          severity: "critical",
          title: `Reconciliation overdue by ${Math.abs(daysLeft)} day${Math.abs(daysLeft) === 1 ? "" : "s"}: ${label(a)}, ${periodLabel(period)}`,
          detail: facts.tieoutRun
            ? facts.pendingHolds > 0
              ? `${facts.pendingHolds} hold${facts.pendingHolds === 1 ? "" : "s"} still pending.`
              : "Holds are cleared. Finish the reconciliation in QBO and verify it."
            : "Statement is uploaded but the tie-out has not been run.",
          amount_cents: null,
          href: ap ? (facts.tieoutRun && facts.pendingHolds === 0 ? "/runner" : `/tieout/${ap.id}`) : "/tieout",
          action: facts.tieoutRun && facts.pendingHolds === 0 ? "Open runner" : "Open tie-out",
        });
      } else if (facts.tieoutRun && facts.pendingHolds > 0) {
        out.push({
          ...common,
          id: `holds:${a.id}:${period}`,
          kind: "holds_pending",
          severity: daysLeft <= 3 ? "warn" : "info",
          title: `${facts.pendingHolds} hold${facts.pendingHolds === 1 ? "" : "s"} pending: ${label(a)}, ${periodLabel(period)}`,
          detail: `Reconciliation is due in ${daysLeft} day${daysLeft === 1 ? "" : "s"}.`,
          amount_cents: null,
          href: `/holds?account=${a.id}&period=${period}`,
          action: "Review holds",
        });
      }

      if (facts.unverifiedBatches > 0) {
        out.push({
          ...common,
          id: `batch:${a.id}:${period}`,
          kind: "batch_unverified",
          severity: "warn",
          title: `${facts.unverifiedBatches} approved batch${facts.unverifiedBatches === 1 ? "" : "es"} not yet verified in QBO: ${label(a)}`,
          detail: "Run them with Claude for Chrome, then paste the run report to verify.",
          amount_cents: null,
          href: "/runner",
          action: "Open runner",
        });
      }
    }
  }

  // Packages coming due (or overdue) for entities whose accounts are all reconciled.
  for (const cp of input.closePeriods) {
    const e = entityById.get(cp.entity_id);
    if (!e || e.is_excluded || !clientById.has(e.client_id) || cp.package_sent_at) continue;
    if (!input.periods.includes(cp.period)) continue;
    const due = cp.package_due_on ?? packageDueOn(cp.period, e);
    const daysLeft = daysBetween(today, due);
    if (daysLeft > 7) continue;
    out.push({
      id: `pkg:${cp.id}`,
      kind: "package_due",
      severity: daysLeft < 0 ? "critical" : statusRank(cp.status) >= statusRank("reconciled") ? "info" : "warn",
      title: `${periodLabel(cp.period)} package ${daysLeft < 0 ? `overdue by ${plural(Math.abs(daysLeft), "day")}` : daysLeft === 0 ? "due today" : `due in ${plural(daysLeft, "day")}`}: ${e.short_name}`,
      detail:
        statusRank(cp.status) >= statusRank("reconciled")
          ? "Every account is reconciled. Build and send the package."
          : `Close is at "${STATUS_LABEL[cp.status]}".`,
      client_id: e.client_id,
      entity_id: e.id,
      account_id: null,
      period: cp.period,
      due_on: due,
      days_left: daysLeft,
      amount_cents: null,
      href: "/packages",
      action: "Open packages",
    });
  }

  // Client questions that have gone quiet.
  for (const q of input.questions) {
    if (q.audience !== "client" || q.status !== "open" || !q.last_sent_at) continue;
    if (!clientById.has(q.client_id)) continue;
    const age = daysBetween(q.last_sent_at.slice(0, 10), today);
    if (age < input.unansweredDays) continue;
    out.push({
      id: `q:${q.id}`,
      kind: "client_unanswered",
      severity: age >= input.unansweredDays * 2 ? "warn" : "info",
      title: `Client item #${q.question_no} unanswered for ${plural(age, "day")}`,
      detail: q.question_text,
      client_id: q.client_id,
      entity_id: q.entity_id,
      account_id: null,
      period: q.period,
      due_on: null,
      days_left: -age,
      amount_cents: q.amount_cents,
      href: "/open-items",
      action: "Open items",
    });
  }

  // Open hygiene alerts that are not already covered above.
  for (const al of input.alerts) {
    if (al.status !== "open" || al.kind === "feed_error" || al.kind === "ocr_ambiguity") continue;
    const e = entityById.get(al.entity_id);
    if (!e || !clientById.has(e.client_id)) continue;
    const ap = al.account_id && al.period ? apByKey.get(apKey(al.account_id, al.period)) : null;
    out.push({
      id: `al:${al.id}`,
      kind: al.kind === "closed_period_drift" ? "drift" : "hygiene",
      severity: al.severity,
      title: al.title,
      detail: al.detail,
      client_id: e.client_id,
      entity_id: e.id,
      account_id: al.account_id,
      period: al.period,
      due_on: null,
      days_left: null,
      amount_cents: al.amount_cents,
      href: ap ? `/tieout/${ap.id}` : "/tieout",
      action: "Review",
    });
  }

  void accountById;
  return out.sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      (a.days_left ?? 9999) - (b.days_left ?? 9999) ||
      a.title.localeCompare(b.title),
  );
}

// ---------------------------------------------------------------- calendar

export interface CalendarItem {
  id: string;
  date: ISODate;
  kind: "statement_close" | "recon_due" | "package_due" | "tax" | "reporting" | "custom";
  title: string;
  client_id: ID | null;
  entity_id: ID | null;
  account_id: ID | null;
  period: Period | null;
  done: boolean;
}

export function buildCalendar(input: {
  periods: Period[];
  entities: Entity[];
  accounts: Account[];
  accountPeriods: AccountPeriod[];
  closePeriods: ClosePeriod[];
}): CalendarItem[] {
  const items: CalendarItem[] = [];
  const entityById = new Map(input.entities.map((e) => [e.id, e]));
  const apByKey = new Map(input.accountPeriods.map((ap) => [`${ap.account_id}:${ap.period}`, ap]));
  const cpByKey = new Map(input.closePeriods.map((cp) => [`${cp.entity_id}:${cp.period}`, cp]));

  for (const period of input.periods) {
    for (const a of input.accounts) {
      const e = entityById.get(a.entity_id);
      if (!e || e.is_excluded || a.is_excluded || !a.is_active) continue;
      const ap = apByKey.get(`${a.id}:${period}`);
      const name = `${e.short_name} ${a.name} ${maskAccount(a.account_mask)}`;
      const common = { client_id: e.client_id, entity_id: e.id, account_id: a.id, period };
      items.push({
        ...common,
        id: `close:${a.id}:${period}`,
        date: statementCloseDate(period, a.statement_close_day),
        kind: "statement_close",
        title: `Statement closes: ${name}`,
        done: Boolean(ap && (ap.statement_document_id || ap.ending_balance_cents !== null)),
      });
      items.push({
        ...common,
        id: `recon:${a.id}:${period}`,
        date: ap?.recon_due_on ?? reconDueOn(period, a, e),
        kind: "recon_due",
        title: `Reconciliation due: ${name}`,
        done: ap?.recon_status === "verified",
      });
    }
    for (const e of input.entities) {
      if (e.is_excluded) continue;
      const cp = cpByKey.get(`${e.id}:${period}`);
      items.push({
        id: `pkg:${e.id}:${period}`,
        date: cp?.package_due_on ?? packageDueOn(period, e),
        kind: "package_due",
        title: `${periodLabel(period)} package due: ${e.short_name}`,
        client_id: e.client_id,
        entity_id: e.id,
        account_id: null,
        period,
        done: Boolean(cp?.package_sent_at),
      });
    }
  }
  return items.sort((a, b) => a.date.localeCompare(b.date) || a.title.localeCompare(b.title));
}
