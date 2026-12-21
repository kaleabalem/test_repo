import { ArrowLeftRight } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";

import { Money } from "@/components/app/money";
import { EmptyState, PageHeader, Section, StatCard } from "@/components/app/page-header";
import { Callout, Pill } from "@/components/app/pill";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { db } from "@/lib/db";
import type { ID, IntercompanyPair } from "@/lib/db/types";
import { dueSchedule } from "@/lib/engine/music";
import { comparePeriods, formatUsd, periodBounds, periodLabel, plural, sumCents, todayISO } from "@/lib/format";
import { cn } from "@/lib/utils";

import { ModulesOff } from "../_components/modules-off";
import { loadTouringScope } from "../_lib/scope";
import { AddPairButton, PairsTable, ScanButton } from "./pairs";
import type { PairEntityOption, PairGroup, PairLineOption, PairSide, PairView } from "./types";

export const metadata: Metadata = { title: "Intercompany" };

export default async function IntercompanyPage({ searchParams }: { searchParams: Promise<{ client?: string | string[] }> }) {
  const t = await loadTouringScope();
  if (!t.enabled) return <ModulesOff title="Intercompany" clientName={t.ws.client?.name ?? null} />;

  const sp = await searchParams;
  const wanted = typeof sp.client === "string" ? sp.client : null;
  const entitiesOf = (clientId: ID) => t.entities.filter((e) => e.client_id === clientId);
  // One client at a time. Entities of different clients are never paired.
  const client =
    t.clients.find((c) => c.id === wanted) ?? t.clients.find((c) => entitiesOf(c.id).length >= 2) ?? t.clients[0];
  const entities = entitiesOf(client.id);
  const entityIds = entities.map((e) => e.id);
  const accounts = t.accounts.filter((a) => entityIds.includes(a.entity_id));
  const period = t.ws.scope.period;
  const month = periodLabel(period);
  const registry = t.ws.registry;

  const store = await db();
  const allPairs = await store.list("intercompany_pairs", { where: { client_id: client.id }, orderBy: "txn_date", ascending: false });
  const pairs = allPairs.filter((p) => comparePeriods(p.period, period) <= 0);
  const laterCount = allPairs.length - pairs.length;
  const citedIds = [
    ...new Set(pairs.flatMap((p) => [p.from_statement_line_id, p.to_statement_line_id]).filter((id): id is string => Boolean(id))),
  ];
  const [citedLines, monthLines] = await Promise.all([
    citedIds.length > 0 ? store.list("statement_lines", { where: { id: citedIds } }) : [],
    entityIds.length > 1 ? store.list("statement_lines", { where: { entity_id: entityIds, period }, orderBy: "posted_date" }) : [],
  ]);
  const lineById = new Map(citedLines.map((l) => [l.id, l]));

  const side = (entityId: ID, accountId: ID, lineId: ID | null): PairSide => {
    const entity = registry.entityById.get(entityId);
    const account = registry.accountById.get(accountId);
    const line = lineId ? lineById.get(lineId) : undefined;
    return {
      entity_short: entity?.short_name ?? "Unknown entity",
      entity_name: entity?.name ?? "Unknown entity",
      account_name: account?.name ?? "Unknown account",
      account_mask: account?.account_mask ?? "",
      // A line is cited only when it sits on the account this side names.
      line:
        line && line.account_id === accountId
          ? { line_no: line.line_no, posted_date: line.posted_date, description: line.description, amount_cents: line.amount_cents }
          : null,
    };
  };
  const view = (p: IntercompanyPair): PairView => ({
    id: p.id,
    period: p.period,
    txn_date: p.txn_date,
    amount_cents: p.amount_cents,
    kind: p.kind,
    status: p.status,
    detected_by: p.detected_by,
    note: p.note,
    from: side(p.from_entity_id, p.from_account_id, p.from_statement_line_id),
    to: side(p.to_entity_id, p.to_account_id, p.to_statement_line_id),
  });
  const groups: PairGroup[] = [...new Set(pairs.map((p) => p.period))]
    .sort((a, b) => comparePeriods(b, a))
    .map((per) => ({ period: per, label: periodLabel(per, { long: true }), rows: pairs.filter((p) => p.period === per).map(view) }));

  // Due-To / Due-From: confirmed pairs only, through the month in scope.
  const confirmed = pairs.filter((p) => p.status === "confirmed");
  const suggested = pairs.filter((p) => p.status === "suggested");
  const due = dueSchedule(confirmed);
  const pairKeys = [...new Set(confirmed.map((p) => [p.from_entity_id, p.to_entity_id].sort().join("|")))];
  const schedule = pairKeys
    .map((key) => {
      const [a, b] = key.split("|");
      const row = due.find((d) => [d.creditor_entity_id, d.debtor_entity_id].sort().join("|") === key);
      // With no balance left, keep a stable order so the row still shows what moved each way.
      const creditor = row?.creditor_entity_id ?? a;
      const debtor = row?.debtor_entity_id ?? b;
      const sent = confirmed.filter((p) => p.from_entity_id === creditor && p.to_entity_id === debtor);
      const back = confirmed.filter((p) => p.from_entity_id === debtor && p.to_entity_id === creditor);
      return {
        key,
        creditor: registry.entityById.get(creditor),
        debtor: registry.entityById.get(debtor),
        sentCents: sumCents(sent.map((p) => p.amount_cents)),
        sentCount: sent.length,
        backCents: sumCents(back.map((p) => p.amount_cents)),
        backCount: back.length,
        balanceCents: row?.balance_cents ?? 0,
      };
    })
    .sort((x, y) => y.balanceCents - x.balanceCents);

  const entityOptions: PairEntityOption[] = entities.map((e) => ({
    id: e.id,
    label: e.name,
    accounts: accounts.filter((a) => a.entity_id === e.id).map((a) => ({ id: a.id, label: `${a.name} ...${a.account_mask}` })),
  }));
  const taken = new Set(
    allPairs.filter((p) => p.status !== "rejected").flatMap((p) => [p.from_statement_line_id, p.to_statement_line_id]),
  );
  const accountIds = new Set(accounts.map((a) => a.id));
  const lineOptions: PairLineOption[] = monthLines
    .filter((l) => accountIds.has(l.account_id) && !taken.has(l.id))
    .map((l) => ({
      id: l.id,
      account_id: l.account_id,
      line_no: l.line_no,
      posted_date: l.posted_date,
      amount_cents: l.amount_cents,
      description: l.description,
    }));
  const today = todayISO(t.ws.settings.timezone);
  const monthEnd = periodBounds(period).end;
  const canPair = entities.length >= 2;

  return (
    <>
      <PageHeader
        title="Intercompany"
        description={`Money that moved between the entities of ${client.name}. A pair counts only after you confirm it.`}
        actions={
          canPair ? (
            <>
              <ScanButton clientId={client.id} month={month} />
              <AddPairButton
                clientId={client.id}
                clientName={client.name}
                entities={entityOptions}
                lines={lineOptions}
                month={month}
                defaultDate={monthEnd < today ? monthEnd : today}
              />
            </>
          ) : null
        }
      />

      {t.clients.length > 1 ? (
        <nav aria-label="Client" className="mb-5 flex flex-wrap items-center gap-1.5 text-sm">
          <span className="mr-1 text-xs text-muted-foreground">One client at a time:</span>
          {t.clients.map((c) => (
            <Link
              key={c.id}
              href={`/touring/intercompany?client=${c.id}`}
              aria-current={c.id === client.id ? "page" : undefined}
              className={cn(
                "flex h-7 items-center rounded-md border px-2.5 text-[13px] font-medium transition-colors",
                c.id === client.id ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card text-foreground/70 hover:text-foreground",
              )}
            >
              {c.name}
            </Link>
          ))}
        </nav>
      ) : null}

      {!canPair ? (
        <Section>
          <EmptyState
            icon={<ArrowLeftRight />}
            title={`${client.name} has ${entities.length === 1 ? "one entity" : "no entities"} in closes`}
            description="Intercompany pairs need two entities of the same client. Entities of different clients are never paired."
          />
        </Section>
      ) : (
        <div className="grid gap-6">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <StatCard
              label="Suggested, waiting for you"
              value={suggested.length}
              hint={
                suggested.length > 0
                  ? `${formatUsd(sumCents(suggested.map((p) => p.amount_cents)))} not in the schedule until confirmed`
                  : "Nothing waiting"
              }
              tone={suggested.length > 0 ? "ai" : undefined}
            />
            <StatCard
              label={`Confirmed through ${month}`}
              value={confirmed.length}
              hint={`${plural(confirmed.filter((p) => p.period === period).length, "pair")} dated in ${month}`}
            />
            <StatCard
              label="Open balances between entities"
              value={schedule.filter((s) => s.balanceCents !== 0).length}
              hint="From confirmed pairs only"
            />
          </div>

          <Section
            title={`Pairs through ${month}`}
            description="Each side names its entity, its masked account and the statement line it comes from."
            bodyClassName="overflow-x-auto"
          >
            {groups.length === 0 ? (
              <EmptyState
                icon={<ArrowLeftRight />}
                title="No pairs yet"
                description={`Scan ${month} to look for equal and opposite amounts between two entities, or add a pair by hand.`}
              />
            ) : (
              <PairsTable groups={groups} />
            )}
          </Section>
          {laterCount > 0 ? (
            <p className="-mt-3 text-xs text-muted-foreground">
              {plural(laterCount, "pair")} dated after {month} {laterCount === 1 ? "is" : "are"} not shown. Move the month forward to see them.
            </p>
          ) : null}

          <Section
            title="Due-To / Due-From schedule"
            description={`Who owes whom at the end of ${month}, from the ${plural(confirmed.length, "confirmed pair")} above. Suggested and rejected pairs are left out.`}
            bodyClassName="overflow-x-auto"
          >
            {schedule.length === 0 ? (
              <p className="px-4 py-6 text-sm text-muted-foreground">No confirmed pairs yet, so no entity owes another.</p>
            ) : (
              <Table className="text-[13px] [&_td]:align-top">
                <TableHeader>
                  <TableRow className="text-xs hover:bg-transparent">
                    <TableHead className="pl-4">Owes (Due To on its books)</TableHead>
                    <TableHead>Is owed (Due From on its books)</TableHead>
                    <TableHead className="text-right">Advanced</TableHead>
                    <TableHead className="text-right">Paid back</TableHead>
                    <TableHead className="pr-4 text-right">Balance owed</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {schedule.map((s) => (
                    <TableRow key={s.key} data-due={`${s.debtor?.short_name ?? ""}|${s.creditor?.short_name ?? ""}`}>
                      <TableCell className="pl-4 whitespace-normal">
                        <Pill tone="idle">{s.debtor?.short_name ?? "Unknown entity"}</Pill>
                        <div className="mt-1 text-xs text-muted-foreground">
                          {s.balanceCents === 0 ? "Owes nothing to" : "Due to"} {s.creditor?.short_name}
                        </div>
                      </TableCell>
                      <TableCell className="whitespace-normal">
                        <Pill tone="idle">{s.creditor?.short_name ?? "Unknown entity"}</Pill>
                        <div className="mt-1 text-xs text-muted-foreground">
                          {s.balanceCents === 0 ? "Is owed nothing by" : "Due from"} {s.debtor?.short_name}
                        </div>
                      </TableCell>
                      <TableCell className="text-right">
                        <Money cents={s.sentCents} />
                        <div className="text-xs text-muted-foreground">
                          {plural(s.sentCount, "pair")} from {s.creditor?.short_name}
                        </div>
                      </TableCell>
                      <TableCell className="text-right">
                        <Money cents={s.backCents} />
                        <div className="text-xs text-muted-foreground">
                          {plural(s.backCount, "pair")} from {s.debtor?.short_name}
                        </div>
                      </TableCell>
                      <TableCell className="pr-4 text-right text-sm font-semibold" data-testid="due-balance">
                        <Money cents={s.balanceCents} symbol />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </Section>

          <Callout tone="idle">
            These balances are eliminated only in the optional Combined View of the monthly package, never inside an entity&apos;s own books. Each entity
            keeps its own Due To or Due From, and nothing here is posted to QBO.
          </Callout>
        </div>
      )}
    </>
  );
}
