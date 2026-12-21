/**
 * View model for the close matrix. Pure functions: the page loads the registry
 * and one list of account periods, and everything here is indexed in memory.
 *
 * Rules the matrix must hold to:
 *   - A cell is the account's status for that month, straight from account_periods.
 *   - An entity is as far along as its least advanced included account, and a
 *     client as its least advanced entity.
 *   - Excluded entities, excluded accounts and inactive accounts are listed but
 *     get no pill and are never counted in a rollup or a completion figure.
 *   - A month whose statement has not closed yet is blank, and so is a month
 *     before the first one on record for the account.
 */

import type { Account, AccountPeriod, Client, CloseStatus, Entity, ID, ISODate, Period } from "@/lib/db/types";
import { CLOSE_STATUSES } from "@/lib/db/types";
import { reconDueOn, rollupStatus, STATUS_LABEL, statusRank } from "@/lib/engine/close";
import {
  daysBetween,
  formatDate,
  formatUsd,
  maskAccount,
  monthShort,
  periodLabel,
  periodOf,
  periodsOfYear,
  plural,
  statementCloseDate,
  todayISO,
} from "@/lib/format";

export interface AccountCell {
  period: Period;
  /** Null means the cell is blank: the statement has not closed yet, or the month is before the first one on record. */
  status: CloseStatus | null;
  blank: "future" | "untracked" | null;
  /** Where a click goes: the tie-out when a statement is in, the vault when nothing is uploaded yet. */
  href: string | null;
  /** Full status label, for the tooltip. */
  label: string;
  /** Key facts for the tooltip: unexplained amount, reconciliation deadline. */
  facts: string[];
  /** Something on this cell needs attention beyond its status. */
  flag: "variance" | "overdue" | null;
}

export interface RollupCell {
  period: Period;
  /** Null when no included account has a status that month. */
  status: CloseStatus | null;
  label: string;
  facts: string[];
}

export interface AccountRow {
  id: ID;
  name: string;
  mask: string;
  cells: AccountCell[];
}

export interface EntityRow {
  id: ID;
  name: string;
  legalName: string;
  accountCount: number;
  cells: RollupCell[];
  accounts: AccountRow[];
}

export interface ExcludedRow {
  id: string;
  name: string;
  mask: string | null;
  /** "Excluded" for entities and accounts flagged is_excluded, "Inactive" for closed accounts. */
  tag: "Excluded" | "Inactive";
  reason: string;
  /** Accounts sit one level under their excluded entity. */
  nested: boolean;
}

export interface ClientRow {
  id: ID;
  name: string;
  code: string;
  cells: RollupCell[];
  entities: EntityRow[];
  excluded: ExcludedRow[];
}

export interface MonthSummary {
  period: Period;
  short: string;
  label: string;
  inScope: boolean;
  /** Included accounts with a status this month. Zero means the month is blank. */
  total: number;
  /** Of those, how many are reconciled at $0.00 or beyond. */
  reconciled: number;
}

export interface Glance {
  period: Period;
  counts: Record<CloseStatus, number>;
  total: number;
  /** Included accounts whose statement for the month has not closed yet. */
  notYetClosed: number;
}

export interface MatrixModel {
  year: number;
  months: MonthSummary[];
  clients: ClientRow[];
  glance: Glance;
}

export interface MatrixInput {
  year: number;
  scopePeriod: Period;
  today: ISODate;
  timezone: string;
  clients: Client[];
  /** Every entity of the clients in scope, excluded ones included. */
  entities: Entity[];
  /** Every account of those entities, excluded and inactive ones included. */
  accounts: Account[];
  accountPeriods: AccountPeriod[];
}

const RECONCILED = statusRank("reconciled");

const hasStatement = (ap: AccountPeriod) => ap.statement_document_id !== null || ap.ending_balance_cents !== null;

const isIncluded = (a: Account, e: Entity) => a.is_active && !a.is_excluded && !e.is_excluded;

/**
 * The first month each account is tracked from: its earliest account period, or
 * the month it was added when it has none. Months before that are not part of
 * any close and are shown blank instead of "Not Started".
 */
export function trackedFrom(
  accounts: Pick<Account, "id" | "created_at">[],
  accountPeriods: Pick<AccountPeriod, "account_id" | "period">[],
): Map<ID, Period> {
  const first = new Map<ID, Period>();
  for (const ap of accountPeriods) {
    const seen = first.get(ap.account_id);
    if (!seen || ap.period < seen) first.set(ap.account_id, ap.period);
  }
  for (const a of accounts) if (!first.has(a.id)) first.set(a.id, periodOf(a.created_at));
  return first;
}

function accountCell(
  account: Account,
  entity: Entity,
  period: Period,
  ap: AccountPeriod | undefined,
  firstTracked: Period,
  today: ISODate,
  timezone: string,
): AccountCell {
  const blankCell = (blank: "future" | "untracked", fact: string): AccountCell => ({
    period,
    status: null,
    blank,
    href: null,
    label: "",
    facts: [fact],
    flag: null,
  });

  const closeDate = statementCloseDate(period, account.statement_close_day);
  const status: CloseStatus = ap?.status ?? "not_started";
  if (!ap && period < firstTracked) {
    return blankCell("untracked", `Not tracked yet. The first month on record is ${periodLabel(firstTracked)}.`);
  }
  if (status === "not_started" && closeDate > today) {
    return blankCell("future", `Statement closes ${formatDate(closeDate, { year: true })}.`);
  }

  const facts: string[] = [];
  const reconciled = statusRank(status) >= RECONCILED;
  const due = ap?.recon_due_on ?? reconDueOn(period, account, entity);
  const unexplained = ap?.unexplained_cents ?? 0;
  let flag: AccountCell["flag"] = null;

  if (!ap || !hasStatement(ap)) facts.push("No statement uploaded yet.");
  if (unexplained !== 0) {
    facts.push(`Unexplained ${formatUsd(unexplained)}.`);
    flag = "variance";
  }
  if (reconciled) {
    if (ap?.recon_verified_at) {
      const on = formatDate(todayISO(timezone, new Date(ap.recon_verified_at)), { year: true });
      facts.push(`Verified at $0.00 difference on ${on}${ap.recon_verified_by ? ` by ${ap.recon_verified_by}` : ""}.`);
    }
    facts.push(`Reconciliation was due ${formatDate(due, { year: true })}.`);
  } else {
    const daysLeft = daysBetween(today, due);
    if (daysLeft < 0) {
      facts.push(`Reconciliation was due ${formatDate(due, { year: true })}, ${plural(-daysLeft, "day")} overdue.`);
      flag = flag ?? "overdue";
    } else if (daysLeft === 0) {
      facts.push("Reconciliation is due today.");
    } else {
      facts.push(`Reconciliation due ${formatDate(due, { year: true })}, in ${plural(daysLeft, "day")}.`);
    }
  }

  return {
    period,
    status,
    blank: null,
    href: ap && hasStatement(ap) ? `/tieout/${ap.id}` : `/vault?period=${period}`,
    label: STATUS_LABEL[status],
    facts,
    flag,
  };
}

function rollupCell(period: Period, name: string, statuses: CloseStatus[], unit: "account" | "entity"): RollupCell {
  if (statuses.length === 0) return { period, status: null, label: "", facts: [] };
  const status = rollupStatus(statuses);
  const done = statuses.filter((s) => statusRank(s) >= RECONCILED).length;
  return {
    period,
    status,
    label: STATUS_LABEL[status],
    facts: [
      `${name}, ${periodLabel(period)}.`,
      `${done} of ${plural(statuses.length, unit === "account" ? "account" : "entity", unit === "account" ? "accounts" : "entities")} reconciled.`,
      unit === "account" ? "As far along as its least advanced account." : "As far along as its least advanced entity.",
    ],
  };
}

export function buildMatrix(input: MatrixInput): MatrixModel {
  const { year, today, timezone, scopePeriod } = input;
  const periods = periodsOfYear(year);
  const apByKey = new Map(input.accountPeriods.map((ap) => [`${ap.account_id}:${ap.period}`, ap]));
  const firstTracked = trackedFrom(input.accounts, input.accountPeriods);
  const accountsByEntity = new Map<ID, Account[]>();
  for (const a of input.accounts) {
    const list = accountsByEntity.get(a.entity_id);
    if (list) list.push(a);
    else accountsByEntity.set(a.entity_id, [a]);
  }

  const monthTotals = periods.map(() => ({ total: 0, reconciled: 0 }));
  const cellFor = (a: Account, e: Entity, period: Period) =>
    accountCell(a, e, period, apByKey.get(`${a.id}:${period}`), firstTracked.get(a.id) ?? period, today, timezone);

  const clients: ClientRow[] = input.clients.map((client) => {
    const entities = input.entities.filter((e) => e.client_id === client.id);
    const excluded: ExcludedRow[] = [];

    const entityRows: EntityRow[] = entities
      .filter((e) => !e.is_excluded)
      .map((e) => {
        const all = accountsByEntity.get(e.id) ?? [];
        const accounts: AccountRow[] = all
          .filter((a) => isIncluded(a, e))
          .map((a) => ({
            id: a.id,
            name: a.name,
            mask: maskAccount(a.account_mask),
            cells: periods.map((p) => cellFor(a, e, p)),
          }));

        for (const a of all.filter((x) => !isIncluded(x, e))) {
          excluded.push({
            id: a.id,
            name: `${e.short_name} ${a.name}`,
            mask: maskAccount(a.account_mask),
            tag: a.is_excluded ? "Excluded" : "Inactive",
            reason: a.is_excluded
              ? (a.exclusion_reason ?? "Excluded from the close.")
              : "Closed account. Not part of the close.",
            nested: false,
          });
        }

        const cells = periods.map((p, i) => {
          const statuses = accounts.map((row) => row.cells[i].status).filter((s): s is CloseStatus => s !== null);
          monthTotals[i].total += statuses.length;
          monthTotals[i].reconciled += statuses.filter((s) => statusRank(s) >= RECONCILED).length;
          return rollupCell(p, e.short_name, statuses, "account");
        });
        return { id: e.id, name: e.short_name, legalName: e.name, accountCount: accounts.length, cells, accounts };
      });

    for (const e of entities.filter((x) => x.is_excluded)) {
      excluded.push({
        id: e.id,
        name: e.short_name,
        mask: null,
        tag: "Excluded",
        reason: e.exclusion_reason ?? "Excluded from the close.",
        nested: false,
      });
      for (const a of accountsByEntity.get(e.id) ?? []) {
        excluded.push({
          id: a.id,
          name: a.name,
          mask: maskAccount(a.account_mask),
          tag: "Excluded",
          reason: a.exclusion_reason ?? `Belongs to ${e.short_name}, which is excluded.`,
          nested: true,
        });
      }
    }

    const cells = periods.map((p, i) => {
      const statuses = entityRows.map((row) => row.cells[i].status).filter((s): s is CloseStatus => s !== null);
      return rollupCell(p, client.name, statuses, "entity");
    });
    return { id: client.id, name: client.name, code: client.code, cells, entities: entityRows, excluded };
  });

  const months: MonthSummary[] = periods.map((p, i) => ({
    period: p,
    short: monthShort(p),
    label: periodLabel(p),
    inScope: p === scopePeriod,
    total: monthTotals[i].total,
    reconciled: monthTotals[i].reconciled,
  }));

  // "This month at a glance" always describes the month in scope, whichever year is on screen.
  const counts = Object.fromEntries(CLOSE_STATUSES.map((s) => [s, 0])) as Record<CloseStatus, number>;
  let notYetClosed = 0;
  const entityById = new Map(input.entities.map((e) => [e.id, e]));
  const inScopeClients = new Set(input.clients.map((c) => c.id));
  for (const a of input.accounts) {
    const e = entityById.get(a.entity_id);
    if (!e || !inScopeClients.has(e.client_id) || !isIncluded(a, e)) continue;
    const cell = cellFor(a, e, scopePeriod);
    if (cell.status) counts[cell.status] += 1;
    else if (cell.blank === "future") notYetClosed += 1;
  }
  const total = CLOSE_STATUSES.reduce((sum, s) => sum + counts[s], 0);

  return { year, months, clients, glance: { period: scopePeriod, counts, total, notYetClosed } };
}
