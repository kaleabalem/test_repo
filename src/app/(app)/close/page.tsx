import { ChevronLeft, ChevronRight, LayoutGrid } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";

import { EmptyState, PageHeader, Section } from "@/components/app/page-header";
import { StatusPill, STATUS_TONE } from "@/components/app/status-pill";
import { TONE } from "@/components/app/pill";
import { Button } from "@/components/ui/button";
import { loadCloseSnapshot } from "@/lib/close-data";
import { CLOSE_STATUSES } from "@/lib/db/types";
import { statusRank } from "@/lib/engine/close";
import { periodLabel, plural } from "@/lib/format";
import { cn } from "@/lib/utils";

import { CloseMatrix } from "./close-matrix";
import { buildMatrix } from "./model";

export const metadata: Metadata = { title: "Close Tracker" };

function YearSwitcher({ year, min, max }: { year: number; min: number; max: number }) {
  const step = (target: number, label: string, icon: React.ReactNode) =>
    target < min || target > max ? (
      <Button variant="ghost" size="icon-sm" disabled aria-label={label}>
        {icon}
      </Button>
    ) : (
      <Button asChild variant="ghost" size="icon-sm">
        <Link href={`/close?year=${target}`} aria-label={label} scroll={false}>
          {icon}
        </Link>
      </Button>
    );
  return (
    <div className="flex items-center gap-0.5 rounded-lg border border-border bg-card p-0.5">
      {step(year - 1, `Show ${year - 1}`, <ChevronLeft />)}
      <span className="num px-2 text-sm font-semibold" aria-live="polite">
        {year}
      </span>
      {step(year + 1, `Show ${year + 1}`, <ChevronRight />)}
    </div>
  );
}

export default async function ClosePage({ searchParams }: { searchParams: Promise<{ year?: string | string[] }> }) {
  const params = await searchParams;
  const snap = await loadCloseSnapshot();
  const { ws, today } = snap;
  const period = ws.scope.period;

  // One list of account periods (already loaded with the snapshot) drives the whole page.
  const scopeYear = Number(period.slice(0, 4));
  const todayYear = Number(today.slice(0, 4));
  const firstYear = snap.accountPeriods.reduce((min, ap) => Math.min(min, Number(ap.period.slice(0, 4))), scopeYear);
  const minYear = Math.min(firstYear, scopeYear);
  const maxYear = Math.max(todayYear, scopeYear);
  const requested = Array.isArray(params.year) ? params.year[0] : params.year;
  const year = requested && /^\d{4}$/.test(requested) ? Math.min(Math.max(Number(requested), minYear), maxYear) : scopeYear;

  const model = buildMatrix({
    year,
    scopePeriod: period,
    today,
    timezone: ws.settings.timezone,
    clients: ws.clients,
    entities: ws.entities,
    accounts: ws.accounts,
    accountPeriods: snap.accountPeriods,
  });
  const { glance } = model;
  const reconciled = CLOSE_STATUSES.filter((s) => statusRank(s) >= statusRank("reconciled")).reduce(
    (sum, s) => sum + glance.counts[s],
    0,
  );
  const hasRows = model.clients.some((c) => c.entities.length > 0 || c.excluded.length > 0);

  return (
    <>
      <PageHeader
        title="Close Tracker"
        description="Every account, every month. A status comes from the work itself: the statement, the tie-out, the holds, the $0.00 reconciliation in QBO and the package. It is never set by hand."
        actions={
          <>
            {year !== scopeYear ? (
              <Button asChild variant="outline" className="bg-card">
                <Link href="/close" scroll={false}>
                  Back to {scopeYear}
                </Link>
              </Button>
            ) : null}
            <YearSwitcher year={year} min={minYear} max={maxYear} />
          </>
        }
      />

      {!hasRows ? (
        <Section>
          <EmptyState
            icon={<LayoutGrid />}
            title="No clients in scope"
            description="Add a client, its entities and its bank and card accounts to start tracking the close."
            action={
              <Button asChild>
                <Link href="/clients">Clients and Entities</Link>
              </Button>
            }
          />
        </Section>
      ) : (
        <Section
          title={`${year} close matrix`}
          description={`${periodLabel(period)} is the month in scope. Click a cell to make its month the month in scope and open that account.`}
          bodyClassName="min-w-0"
        >
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-border px-4 py-2.5">
            {CLOSE_STATUSES.map((s) => (
              <StatusPill key={s} status={s} />
            ))}
            <span className="ml-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <span className="size-2 rounded-full bg-bad" />
              Unexplained amount or overdue
            </span>
            <span className="text-[11px] text-muted-foreground">Blank: statement not closed yet, or before the first month on record</span>
          </div>
          <CloseMatrix months={model.months} clients={model.clients} scope={ws.scope} />
        </Section>
      )}

      <Section
        className="mt-6"
        title={`This month at a glance: ${periodLabel(glance.period, { long: true })}`}
        description={
          glance.total === 0
            ? "No included account has a statement that has closed for this month yet."
            : `${reconciled} of ${plural(glance.total, "included account")} reconciled at $0.00.${
                glance.notYetClosed > 0 ? ` ${plural(glance.notYetClosed, "statement")} not closed yet.` : ""
              }`
        }
      >
        <dl className="grid grid-cols-2 divide-border sm:grid-cols-3 xl:grid-cols-6 xl:divide-x">
          {CLOSE_STATUSES.map((s) => {
            const n = glance.counts[s];
            return (
              <div key={s} className="flex flex-col gap-2 border-b border-border px-4 py-3 xl:border-b-0">
                <dt>
                  <StatusPill status={s} />
                </dt>
                <dd className="flex items-baseline gap-1.5">
                  <span className={cn("num text-2xl font-semibold tracking-tight", n === 0 ? "text-muted-foreground/60" : TONE[STATUS_TONE[s]].text)}>
                    {n}
                  </span>
                  <span className="text-xs text-muted-foreground">{n === 1 ? "account" : "accounts"}</span>
                </dd>
              </div>
            );
          })}
        </dl>
      </Section>
    </>
  );
}
