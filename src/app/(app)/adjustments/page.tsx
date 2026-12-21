import { ArrowRight, CircleCheck, Hand } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";

import { Money } from "@/components/app/money";
import { EmptyState, PageHeader, Section, StatCard } from "@/components/app/page-header";
import { Callout, Pill, type Tone } from "@/components/app/pill";
import { loadWorkspace } from "@/lib/data";
import { db } from "@/lib/db";
import type { Entity, ProposedAdjustment } from "@/lib/db/types";
import { formatDate, formatTimestamp, formatUsd, periodLabel, plural, todayISO } from "@/lib/format";
import { qboCorrectionText } from "@/lib/services/adjustments";
import { cn } from "@/lib/utils";

import { NewProposalDialog, type ProposalEntity } from "./new-proposal-dialog";
import { AdjustmentActions } from "./row-actions";

export const metadata: Metadata = { title: "Proposed Adjustments" };

type Status = ProposedAdjustment["status"];

const SOURCE_LABEL: Record<ProposedAdjustment["source"], string> = {
  tieout: "Tie-out",
  guardrail: "Guardrail",
  loan: "Loan schedule",
  client_answer: "Client answer",
  manual: "Manual",
};

const SOURCE_HINT: Record<ProposedAdjustment["source"], string> = {
  tieout: "Found by the statement to QBO tie-out",
  guardrail: "Raised by an accounting guardrail",
  loan: "From the loan amortization schedule",
  client_answer: "From a confirmed client answer",
  manual: "Written by the CPA",
};

const STATUS_RANK: Record<Status, number> = { proposed: 0, approved: 1, posted: 2, rejected: 3 };
const STATUS_LABEL: Record<Status, string> = {
  proposed: "Proposed",
  approved: "Approved, not posted",
  posted: "Posted in QBO",
  rejected: "Rejected",
};
const STATUS_TONE: Record<Status, Tone> = { proposed: "warn", approved: "warn", posted: "ok", rejected: "idle" };

interface Row {
  adj: ProposedAdjustment;
  /** Amount of the cited QBO row in the latest export, when it is there. */
  qboRowCents: number | null;
  /** The latest QBO export already shows the row in the target account. */
  alreadyInQbo: boolean;
  copyText: string;
  /** Who confirmed the posting and when, from the audit log. */
  posted: { by: string; at: string } | null;
}

export default async function AdjustmentsPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const showAll = (await searchParams).all === "1";
  const ws = await loadWorkspace();
  const store = await db();
  const period = ws.scope.period;
  const tz = ws.settings.timezone;

  // Every period is read so that an open adjustment from another month is never out of sight.
  const all = await store.list("proposed_adjustments", { where: { entity_id: ws.entityIds } });
  const inPeriod = all.filter((a) => a.period === period);
  const shown = showAll ? all : inPeriod;
  const openElsewhere = all.filter((a) => a.period !== period && (a.status === "proposed" || a.status === "approved"));

  const refs = [...new Set(shown.map((a) => a.qbo_row_ref).filter((r): r is string => Boolean(r)))];
  const postedIds = shown.filter((a) => a.status === "posted").map((a) => a.id);
  const [qboRows, postedLogs, coa] = await Promise.all([
    refs.length > 0 ? store.list("qbo_transactions", { where: { entity_id: ws.entityIds, row_ref: refs } }) : [],
    postedIds.length > 0 ? store.list("audit_logs", { where: { action: "adjustment.posted", subject_id: postedIds } }) : [],
    store.list("coa_accounts", { where: { entity_id: ws.entityIds, is_active: true }, orderBy: "name" }),
  ]);

  // A row reference is only trusted when it points at exactly one QBO row of that entity.
  const qboByRef = new Map<string, (typeof qboRows)[number] | null>();
  for (const t of qboRows) {
    const key = `${t.entity_id}|${t.row_ref}`;
    qboByRef.set(key, qboByRef.has(key) ? null : t);
  }
  const postedBySubject = new Map(postedLogs.map((l) => [l.subject_id, { by: l.actor, at: l.created_at }]));

  const groups = ws.includedEntities
    .map((entity) => {
      const rows: Row[] = shown
        .filter((a) => a.entity_id === entity.id)
        .sort(
          (a, b) =>
            STATUS_RANK[a.status] - STATUS_RANK[b.status] ||
            b.period.localeCompare(a.period) ||
            (a.txn_date ?? "").localeCompare(b.txn_date ?? "") ||
            a.created_at.localeCompare(b.created_at),
        )
        .map((adj) => {
          const txn = adj.qbo_row_ref ? (qboByRef.get(`${entity.id}|${adj.qbo_row_ref}`) ?? null) : null;
          const qboRowCents = txn && !txn.is_voided ? txn.amount_cents : null;
          return {
            adj,
            qboRowCents,
            alreadyInQbo: Boolean(txn && !txn.is_voided && txn.category === adj.to_account && adj.status !== "posted"),
            copyText: qboCorrectionText(adj, entity, qboRowCents),
            posted: postedBySubject.get(adj.id) ?? null,
          };
        });
      return { entity, rows };
    })
    .filter((g) => g.rows.length > 0);

  const proposed = inPeriod.filter((a) => a.status === "proposed");
  const approved = inPeriod.filter((a) => a.status === "approved");
  const posted = inPeriod.filter((a) => a.status === "posted");
  const entityCount = (rows: ProposedAdjustment[]) => new Set(rows.map((a) => a.entity_id)).size;

  const proposalEntities: ProposalEntity[] = ws.includedEntities.map((e) => ({
    id: e.id,
    name: ws.scope.clientId === null ? `${e.name} (${ws.registry.clientById.get(e.client_id)?.code ?? ""})` : e.name,
    accounts: coa.filter((c) => c.entity_id === e.id).map((c) => c.name),
  }));

  const dayOf = (ts: string) => formatDate(todayISO(tz, new Date(ts)), { year: true });

  return (
    <>
      <PageHeader
        eyebrow={showAll ? "All periods" : periodLabel(period, { long: true })}
        title="Proposed Adjustments"
        description="Every recommended reclass or correcting entry, with its QBO row, the accounts it moves between, the amount and the reason. You decide each one."
        actions={
          <>
            <div className="flex h-8 items-center rounded-lg border border-border bg-card p-0.5 text-[13px] font-medium">
              <Link
                href="/adjustments"
                aria-current={!showAll ? "page" : undefined}
                className={cn(
                  "rounded-md px-2.5 py-1 transition-colors",
                  !showAll ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {periodLabel(period)}
              </Link>
              <Link
                href="/adjustments?all=1"
                aria-current={showAll ? "page" : undefined}
                className={cn(
                  "rounded-md px-2.5 py-1 transition-colors",
                  showAll ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                All periods
              </Link>
            </div>
            <NewProposalDialog entities={proposalEntities} period={period} periodText={periodLabel(period, { long: true })} />
          </>
        }
      />

      <Callout tone="idle" icon={<Hand />} title="ZEMA Close never posts to QBO" className="mb-4">
        Approving records your decision and nothing else. You make the correction in QBO yourself, using the copied
        instruction, and then mark it as posted here. Amounts and dates are never changed by an adjustment.
      </Callout>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <StatCard
          label="Proposed"
          value={proposed.length}
          hint={
            proposed.length === 0
              ? `Nothing waiting for a decision in ${periodLabel(period)}`
              : `Waiting for your decision, ${plural(entityCount(proposed), "entity", "entities")}, ${periodLabel(period)}`
          }
          tone={proposed.length > 0 ? "warn" : "ok"}
        />
        <StatCard
          label="Approved, awaiting posting"
          value={approved.length}
          hint={
            approved.length === 0
              ? "Nothing left to correct in QBO by hand"
              : `To correct in QBO by hand, ${plural(entityCount(approved), "entity", "entities")}`
          }
          tone={approved.length > 0 ? "warn" : "ok"}
        />
        <StatCard
          label="Posted this month"
          value={posted.length}
          hint={`Confirmed as posted in QBO for ${periodLabel(period)}`}
          tone={posted.length > 0 ? "ok" : "idle"}
        />
      </div>

      {!showAll && openElsewhere.length > 0 ? (
        <Callout tone="warn" className="mt-4">
          {plural(openElsewhere.length, "adjustment")} from other months {openElsewhere.length === 1 ? "is" : "are"} still
          open.{" "}
          <Link href="/adjustments?all=1" className="font-semibold underline underline-offset-2">
            Show all periods
          </Link>
        </Callout>
      ) : null}

      <div className="mt-6 space-y-6">
        {groups.length === 0 ? (
          <Section>
            <EmptyState
              icon={<CircleCheck />}
              title={showAll ? "No proposed adjustments" : `No proposed adjustments for ${periodLabel(period, { long: true })}`}
              description="Tie-outs, guardrails, loan schedules and client answers add proposals here. You can also write one yourself."
            />
          </Section>
        ) : (
          groups.map(({ entity, rows }) => (
            <EntityQueue
              key={entity.id}
              entity={entity}
              clientCode={ws.scope.clientId === null ? (ws.registry.clientById.get(entity.client_id)?.code ?? null) : null}
              rows={rows}
              showPeriod={showAll}
              dayOf={dayOf}
              stamp={(ts) => formatTimestamp(ts, tz)}
            />
          ))
        )}
      </div>
    </>
  );
}

/** One entity's queue. Entities are never mixed in one table. */
function EntityQueue({
  entity,
  clientCode,
  rows,
  showPeriod,
  dayOf,
  stamp,
}: {
  entity: Entity;
  clientCode: string | null;
  rows: Row[];
  showPeriod: boolean;
  dayOf: (ts: string) => string;
  stamp: (ts: string) => string;
}) {
  const company = entity.qbo_company_name ?? entity.name;
  const sum = (status: Status) => rows.filter((r) => r.adj.status === status).reduce((s, r) => s + r.adj.amount_cents, 0);
  const count = (status: Status) => rows.filter((r) => r.adj.status === status).length;

  return (
    <Section
      title={
        <span className="flex flex-wrap items-center gap-2">
          {entity.name}
          {clientCode ? <span className="num text-[11px] font-medium text-muted-foreground">{clientCode}</span> : null}
        </span>
      }
      description={
        entity.qbo_company_name ? `QBO company: ${entity.qbo_company_name}` : "No QBO company name on file for this entity"
      }
      actions={
        <>
          {count("proposed") > 0 ? (
            <Pill tone="warn" dot>
              {count("proposed")} proposed, <span className="num">{formatUsd(sum("proposed"))}</span>
            </Pill>
          ) : null}
          {count("approved") > 0 ? (
            <Pill tone="warn">
              {count("approved")} to post, <span className="num">{formatUsd(sum("approved"))}</span>
            </Pill>
          ) : null}
          {count("posted") > 0 ? (
            <Pill tone="ok" dot>
              {count("posted")} posted, <span className="num">{formatUsd(sum("posted"))}</span>
            </Pill>
          ) : null}
        </>
      }
    >
      {/* Wide screens: one dense table. */}
      <div className="hidden overflow-x-auto lg:block">
        <table className="w-full min-w-[960px] table-fixed text-sm">
          <colgroup>
            <col className="w-[108px]" />
            {showPeriod ? <col className="w-[76px]" /> : null}
            <col />
            <col className="w-[200px]" />
            <col className="w-[136px]" />
            <col className="w-[236px]" />
          </colgroup>
          <thead>
            <tr className="border-b border-border text-left text-xs font-medium text-muted-foreground">
              <th className="px-4 py-2 font-medium">QBO row</th>
              {showPeriod ? <th className="px-3 py-2 font-medium">Period</th> : null}
              <th className="px-3 py-2 font-medium">Correction and reason</th>
              <th className="px-3 py-2 font-medium">From account, to account</th>
              <th className="px-3 py-2 text-right font-medium">Amount</th>
              <th className="px-4 py-2 font-medium">Status and decision</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((row) => {
              const { adj } = row;
              return (
                <tr key={adj.id} id={`adj-${adj.id}`} className={cn("align-top", adj.status === "rejected" && "bg-muted/30")}>
                  <td className="px-4 py-3 whitespace-nowrap">
                    <RowRef adj={adj} />
                  </td>
                  {showPeriod ? <td className="num px-3 py-3 text-xs whitespace-nowrap">{periodLabel(adj.period)}</td> : null}
                  <td className="px-3 py-3">
                    <Correction row={row} dayOf={dayOf} />
                  </td>
                  <td className="px-3 py-3">
                    <Accounts row={row} />
                  </td>
                  <td className="px-3 py-3 text-right">
                    <Amount row={row} />
                  </td>
                  <td className="space-y-2.5 px-4 py-3">
                    <StatusBlock row={row} dayOf={dayOf} stamp={stamp} />
                    <AdjustmentActions id={adj.id} status={adj.status} copyText={row.copyText} company={company} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Phones and tablets: one card per adjustment, so the decision buttons are always in reach. */}
      <ul className="divide-y divide-border lg:hidden">
        {rows.map((row) => {
          const { adj } = row;
          return (
            <li key={adj.id} className={cn("space-y-3 px-4 py-4", adj.status === "rejected" && "bg-muted/30")}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <RowRef adj={adj} inline />
                  {showPeriod ? <span className="num ml-2 text-xs text-muted-foreground">{periodLabel(adj.period)}</span> : null}
                </div>
                <Amount row={row} className="text-right" />
              </div>
              <Correction row={row} dayOf={dayOf} />
              <Accounts row={row} />
              <StatusBlock row={row} dayOf={dayOf} stamp={stamp} inline />
              <AdjustmentActions id={adj.id} status={adj.status} copyText={row.copyText} company={company} />
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

/** What the correction is, why, and where the proposal came from. */
function Correction({ row, dayOf }: { row: Row; dayOf: (ts: string) => string }) {
  const { adj } = row;
  return (
    <div>
      <div className={cn("text-sm font-medium", adj.status === "rejected" && "text-muted-foreground")}>{adj.description}</div>
      <p className="mt-1 text-[13px] leading-snug text-muted-foreground">{adj.reason}</p>
      <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1">
        <Pill tone="idle" title={SOURCE_HINT[adj.source]}>
          {SOURCE_LABEL[adj.source]}
        </Pill>
        <span className="text-[11px] text-muted-foreground">Proposed {dayOf(adj.created_at)}</span>
      </div>
    </div>
  );
}

function RowRef({ adj, inline = false }: { adj: ProposedAdjustment; inline?: boolean }) {
  return (
    <span className={cn(inline ? "inline-flex flex-wrap items-baseline gap-x-2" : "block")}>
      {adj.qbo_row_ref ? (
        <span className="num text-[13px] font-semibold" title="QBO row reference from the Transaction Detail export">
          {adj.qbo_row_ref}
        </span>
      ) : (
        <span className="text-xs text-muted-foreground">No row ref</span>
      )}
      <span className={cn("num text-xs text-muted-foreground", !inline && "mt-0.5 block")}>
        {adj.txn_date ? formatDate(adj.txn_date, { year: true }) : "No date"}
      </span>
    </span>
  );
}

function Accounts({ row }: { row: Row }) {
  const { adj } = row;
  return (
    <div className="text-[13px] leading-snug">
      <div className="text-muted-foreground">{adj.from_account}</div>
      <div className="mt-0.5 flex items-start gap-1.5 font-medium">
        <ArrowRight className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-label="to" />
        <span>{adj.to_account}</span>
      </div>
      {row.alreadyInQbo ? (
        <div className="mt-1.5 text-xs text-ok">
          The latest QBO export already shows row {adj.qbo_row_ref} in {adj.to_account}.
        </div>
      ) : null}
    </div>
  );
}

function Amount({ row, className }: { row: Row; className?: string }) {
  const { adj } = row;
  const rowTotal = row.qboRowCents === null ? null : Math.abs(row.qboRowCents);
  const differs = rowTotal !== null && rowTotal !== Math.abs(adj.amount_cents);
  return (
    <div className={className}>
      <Money cents={adj.amount_cents} symbol className="text-sm font-semibold" />
      {differs ? (
        <div className="num mt-0.5 text-[11px] text-muted-foreground" title={`QBO row ${adj.qbo_row_ref} is ${formatUsd(rowTotal)} in the latest export. This adjustment moves part of it.`}>
          of {formatUsd(rowTotal)} row
        </div>
      ) : null}
    </div>
  );
}

function StatusBlock({
  row,
  dayOf,
  stamp,
  inline = false,
}: {
  row: Row;
  dayOf: (ts: string) => string;
  stamp: (ts: string) => string;
  inline?: boolean;
}) {
  const { adj, posted } = row;
  const decided =
    adj.status !== "proposed" && adj.decided_by
      ? `${adj.status === "rejected" ? "Rejected" : "Approved"} by ${adj.decided_by}${adj.decided_at ? `, ${dayOf(adj.decided_at)}` : ""}`
      : null;
  return (
    <div className={cn(inline ? "flex flex-wrap items-center gap-x-2 gap-y-1" : "space-y-1")}>
      <Pill tone={STATUS_TONE[adj.status]} dot={adj.status === "proposed" || adj.status === "posted"}>
        {STATUS_LABEL[adj.status]}
      </Pill>
      {decided ? (
        <div className="text-[11px] leading-snug text-muted-foreground" title={adj.decided_at ? stamp(adj.decided_at) : undefined}>
          {decided}
        </div>
      ) : null}
      {posted ? (
        <div className="text-[11px] leading-snug text-muted-foreground" title={stamp(posted.at)}>
          Posting confirmed by {posted.by}, {dayOf(posted.at)}
        </div>
      ) : null}
    </div>
  );
}
