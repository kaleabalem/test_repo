import { ArrowRight, CalendarClock, CheckCircle2, CircleAlert, Sparkles } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";

import { Money } from "@/components/app/money";
import { EmptyState, PageHeader, Section, StatCard } from "@/components/app/page-header";
import { Pill, type Tone } from "@/components/app/pill";
import { StatusPill } from "@/components/app/status-pill";
import { Button } from "@/components/ui/button";
import { loadCloseSnapshot } from "@/lib/close-data";
import { db } from "@/lib/db";
import type { CloseStatus } from "@/lib/db/types";
import { CLOSE_STATUSES } from "@/lib/db/types";
import { buildCalendar, rollupStatus, statusRank, type Blocker } from "@/lib/engine/close";
import { addDays, daysBetween, formatDate, periodLabel, plural } from "@/lib/format";
import { formatCost } from "@/lib/llm/pricing";
import { cn } from "@/lib/utils";

export const metadata: Metadata = { title: "Today" };

const SEVERITY_TONE: Record<Blocker["severity"], Tone> = { critical: "bad", warn: "warn", info: "idle" };

const SEGMENT: Record<CloseStatus, string> = {
  not_started: "bg-idle-line",
  statements_uploaded: "bg-idle",
  tied_out: "bg-warn",
  approved_for_qbo: "bg-ai",
  reconciled: "bg-ok",
  package_sent: "bg-ok",
};

interface FirstStep {
  title: string;
  detail: string;
  href: string;
  action: string;
  done: boolean;
}

/** Shown while there are no accounts yet: the four things that turn an empty app into a first close. */
function FirstSteps({ steps }: { steps: FirstStep[] }) {
  const next = steps.findIndex((s) => !s.done);
  return (
    <Section title="Start here" description="Four steps from an empty app to your first reconciled month." className="mb-6">
      <ol className="divide-y divide-border">
        {steps.map((step, i) => (
          <li key={step.title} className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-3">
              <span
                className={cn(
                  "num mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border text-xs font-medium",
                  step.done ? "border-ok-line bg-ok-soft text-ok" : i === next ? "border-ai-line bg-ai-soft text-ai" : "border-idle-line bg-idle-soft text-idle",
                )}
              >
                {step.done ? <CheckCircle2 className="size-3.5" aria-label="Done" /> : i + 1}
              </span>
              <div className="min-w-0">
                <div className="text-sm font-medium">{step.title}</div>
                <p className="mt-0.5 text-[13px] text-muted-foreground">{step.detail}</p>
              </div>
            </div>
            <Button asChild variant={i === next ? "default" : "outline"} size="sm" className={cn("shrink-0 self-start sm:self-auto", i === next ? "" : "bg-card")}>
              <Link href={step.href}>
                {step.action} <ArrowRight />
              </Link>
            </Button>
          </li>
        ))}
      </ol>
    </Section>
  );
}

function dueLabel(b: Blocker): { text: string; tone: Tone } | null {
  if (b.days_left === null || b.due_on === null) return null;
  if (b.days_left < 0) return { text: `${-b.days_left}d overdue`, tone: "bad" };
  if (b.days_left === 0) return { text: "Due today", tone: "warn" };
  return { text: `Due in ${b.days_left}d`, tone: b.days_left <= 3 ? "warn" : "idle" };
}

export default async function TodayPage() {
  const snap = await loadCloseSnapshot();
  const { ws, blockers, today } = snap;
  const period = ws.scope.period;
  const store = await db();
  const usage = await store.list("llm_usage", { where: { period } });
  const scopedUsage = usage.filter((u) => !u.entity_id || ws.entityIds.includes(u.entity_id));
  const costMicros = scopedUsage.reduce((s, u) => s + u.cost_micros, 0);

  const aps = snap.accountPeriods.filter((ap) => ap.period === period);
  const apByAccount = new Map(aps.map((ap) => [ap.account_id, ap]));
  const statusOf = (accountId: string): CloseStatus => apByAccount.get(accountId)?.status ?? "not_started";
  const total = ws.includedAccounts.length;
  const reconciled = ws.includedAccounts.filter((a) => statusRank(statusOf(a.id)) >= statusRank("reconciled")).length;
  const unexplained = aps.filter((ap) => ap.unexplained_cents !== null && ap.unexplained_cents !== 0);
  const unexplainedTotal = unexplained.reduce((s, ap) => s + Math.abs(ap.unexplained_cents ?? 0), 0);

  const upcoming = buildCalendar({
    periods: [period],
    entities: ws.includedEntities,
    accounts: ws.includedAccounts,
    accountPeriods: snap.accountPeriods,
    closePeriods: snap.closePeriods,
  })
    .filter((i) => !i.done && i.kind !== "statement_close" && i.date <= addDays(today, 21))
    .slice(0, 7);

  // First run: no accounts yet in this scope. Show the way in, not an empty dashboard.
  const firstRun = ws.accounts.length === 0;
  const systemChecked = firstRun ? (await store.list("audit_logs", { where: { action: "system.check" }, limit: 1 })).length > 0 : false;
  const firstSteps: FirstStep[] = [
    {
      title: "Check the connections",
      detail: "One click tests the database, file storage, Claude, email and the digest schedule on this deployment, and says what to fix.",
      href: "/settings",
      action: "Open Settings",
      done: systemChecked,
    },
    {
      title: ws.clients.length === 0 ? "Add your first client" : "Add the client's entities and accounts",
      detail: "A client, its entities (one set of books each) and every bank and card account with its last 4 digits and statement close day.",
      href: "/clients",
      action: "Open Clients",
      done: false,
    },
    {
      title: "Upload the month's files",
      detail: "For each account, the statement and the QBO register export. Once per entity, the QBO Account List.",
      href: "/vault",
      action: "Open the Vault",
      done: false,
    },
    {
      title: "Tie out, clear holds, reconcile",
      detail: "Tie-Out proves each account to the cent. Holds, Chrome batches, client questions and the monthly package follow from there.",
      href: "/tieout",
      action: "Open Tie-Out",
      done: false,
    },
  ];

  const urgent = blockers.filter((b) => b.severity !== "info");
  const headline =
    total === 0
      ? "Add a client and its accounts to start a close."
      : urgent.length === 0
        ? `Nothing is blocking the ${periodLabel(period, { long: true })} close.`
        : `${plural(urgent.length, "thing")} ${urgent.length === 1 ? "stands" : "stand"} between you and a finished ${periodLabel(period, { long: true })} close.`;

  return (
    <>
      <PageHeader
        eyebrow={formatDate(today, { year: true })}
        title="Today"
        description={headline}
        actions={
          <Button asChild variant="outline" className="bg-card">
            <Link href="/close">
              Close tracker <ArrowRight />
            </Link>
          </Button>
        }
      />

      {firstRun ? <FirstSteps steps={firstSteps} /> : null}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <StatCard
          label="Accounts reconciled"
          value={
            <>
              {reconciled}
              <span className="text-base font-medium text-muted-foreground"> / {total}</span>
            </>
          }
          hint={`${periodLabel(period)} at $0.00 difference`}
          tone={total > 0 && reconciled === total ? "ok" : "idle"}
          href="/close"
        />
        <StatCard
          label="Holds pending"
          value={snap.counts.holds}
          hint="Waiting on you or the client"
          tone={snap.counts.holds > 0 ? "warn" : "ok"}
          href="/holds"
        />
        <StatCard
          label="Unexplained variance"
          value={<Money cents={unexplainedTotal} symbol />}
          hint={
            unexplained.length === 0
              ? "Every tie-out is fully explained"
              : `${plural(unexplained.length, "account")} not fully explained`
          }
          tone={unexplainedTotal === 0 ? "ok" : "bad"}
          href="/tieout"
        />
        <StatCard
          label="Batches for Chrome"
          value={snap.counts.batches}
          hint="Approved, not yet verified in QBO"
          tone={snap.counts.batches > 0 ? "ai" : "idle"}
          href="/runner"
        />
        <StatCard
          label="Open client questions"
          value={snap.counts.questions}
          hint={`Reminder after ${ws.settings.unanswered_days} days`}
          tone={snap.counts.questions > 0 ? "warn" : "ok"}
          href="/open-items"
          className="col-span-2 lg:col-span-1"
        />
      </div>

      <div className="mt-6 grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_360px]">
        <Section
          title="What is blocking the close"
          description="Most urgent first. Each item links to the place where it gets resolved."
          actions={
            urgent.length > 0 ? (
              <Pill tone="bad" dot>
                {urgent.length} open
              </Pill>
            ) : null
          }
        >
          {blockers.length === 0 ? (
            <EmptyState
              icon={<CheckCircle2 />}
              title={firstRun ? "Nothing to close yet" : "All clear"}
              description={
                firstRun
                  ? "Blockers appear here once a client has accounts: missing statements, unexplained variances, overdue reconciliations and unanswered client items."
                  : "No overdue reconciliations, missing statements, unexplained variances or unanswered client items for this month."
              }
            />
          ) : (
            <ul className="divide-y divide-border">
              {blockers.map((b) => {
                const due = dueLabel(b);
                const client = ws.registry.clientById.get(b.client_id);
                return (
                  <li key={b.id}>
                    <Link
                      href={b.href}
                      className="group flex items-start gap-3 px-4 py-3 transition-colors hover:bg-accent/60 focus-visible:bg-accent/60 focus-visible:outline-none"
                    >
                      <span
                        className={cn(
                          "mt-1.5 size-2 shrink-0 rounded-full",
                          b.severity === "critical" ? "bg-bad" : b.severity === "warn" ? "bg-warn" : "bg-idle",
                        )}
                        aria-label={b.severity}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <span className="text-sm font-medium">{b.title}</span>
                          {due ? <Pill tone={due.tone}>{due.text}</Pill> : null}
                          {ws.scope.clientId === null && client ? (
                            <span className="num text-[11px] text-muted-foreground">{client.code}</span>
                          ) : null}
                        </span>
                        <span className="mt-0.5 block text-[13px] text-muted-foreground">{b.detail}</span>
                      </span>
                      {b.amount_cents !== null ? (
                        <Money
                          cents={b.amount_cents}
                          symbol
                          className={cn("mt-0.5 text-sm font-medium", SEVERITY_TONE[b.severity] === "bad" ? "text-bad" : "")}
                        />
                      ) : null}
                      <span className="mt-0.5 hidden shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground group-hover:text-foreground sm:flex">
                        {b.action} <ArrowRight className="size-3.5" />
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </Section>

        <div className="space-y-6">
          <Section title={`${periodLabel(period)} by entity`} description="An entity is as far along as its least advanced account.">
            {ws.includedEntities.length === 0 ? (
              <EmptyState title="No entities in scope" />
            ) : (
              <ul className="divide-y divide-border">
                {ws.includedEntities.map((e) => {
                  const accounts = ws.includedAccounts.filter((a) => a.entity_id === e.id);
                  const statuses = accounts.map((a) => statusOf(a.id));
                  const rollup = rollupStatus(statuses);
                  return (
                    <li key={e.id} className="px-4 py-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-sm font-medium">{e.short_name}</span>
                        <StatusPill status={rollup} short />
                      </div>
                      <div className="mt-2 flex h-1.5 gap-0.5 overflow-hidden rounded-full">
                        {accounts.length === 0 ? (
                          <span className="h-full flex-1 bg-idle-line" />
                        ) : (
                          [...statuses]
                            .sort((a, b) => statusRank(b) - statusRank(a))
                            .map((s, i) => <span key={i} className={cn("h-full flex-1", SEGMENT[s])} title={s} />)
                        )}
                      </div>
                      <div className="mt-1.5 text-[11px] text-muted-foreground">
                        {plural(accounts.length, "account")},{" "}
                        {statuses.filter((s) => statusRank(s) >= statusRank("reconciled")).length} reconciled
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            <div className="flex flex-wrap gap-x-3 gap-y-1 border-t border-border px-4 py-2.5">
              {CLOSE_STATUSES.filter((s) => s !== "package_sent").map((s) => (
                <span key={s} className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                  <span className={cn("size-1.5 rounded-full", SEGMENT[s])} />
                  {s === "not_started"
                    ? "Not started"
                    : s === "statements_uploaded"
                      ? "Uploaded"
                      : s === "tied_out"
                        ? "Holds"
                        : s === "approved_for_qbo"
                          ? "Approved"
                          : "Reconciled"}
                </span>
              ))}
            </div>
          </Section>

          <Section title="Coming up" actions={<CalendarClock className="size-4 text-muted-foreground" />}>
            {upcoming.length === 0 ? (
              <EmptyState title="Nothing due in the next three weeks" />
            ) : (
              <ul className="divide-y divide-border">
                {upcoming.map((item) => {
                  const days = daysBetween(today, item.date);
                  return (
                    <li key={item.id} className="flex items-center gap-3 px-4 py-2.5">
                      <span className="num w-12 shrink-0 text-xs font-medium text-muted-foreground">{formatDate(item.date)}</span>
                      <span className="min-w-0 flex-1 truncate text-[13px]">{item.title}</span>
                      <Pill tone={days < 0 ? "bad" : days <= 3 ? "warn" : "idle"}>
                        {days < 0 ? `${-days}d late` : days === 0 ? "Today" : `${days}d`}
                      </Pill>
                    </li>
                  );
                })}
              </ul>
            )}
            <div className="border-t border-border px-4 py-2.5">
              <Link href="/calendar" className="text-xs font-medium text-muted-foreground hover:text-foreground">
                Open calendar
              </Link>
            </div>
          </Section>

          <Section title="Claude this month" actions={<Sparkles className="size-4 text-ai" />}>
            <div className="flex items-end justify-between px-4 py-3">
              <div>
                <div className="num text-xl font-semibold">{formatCost(costMicros)}</div>
                <div className="text-xs text-muted-foreground">
                  {plural(scopedUsage.length, "call")} for {periodLabel(period)}
                </div>
              </div>
              <Link href="/settings#usage" className="text-xs font-medium text-muted-foreground hover:text-foreground">
                Usage detail
              </Link>
            </div>
          </Section>

          {snap.alerts.length > 0 ? (
            <Link
              href="/tieout"
              className="flex items-center gap-3 rounded-xl border border-bad-line bg-bad-soft px-4 py-3 text-sm transition-colors hover:border-bad"
            >
              <CircleAlert className="size-4 shrink-0 text-bad" />
              <span className="flex-1">
                <span className="font-semibold text-bad">
                  {snap.alerts.length} hygiene {snap.alerts.length === 1 ? "alert" : "alerts"}
                </span>
                <span className="block text-xs text-foreground/70">Duplicates, voids that cleared, feed errors and coding issues.</span>
              </span>
              <ArrowRight className="size-4 text-bad" />
            </Link>
          ) : null}
        </div>
      </div>
    </>
  );
}
