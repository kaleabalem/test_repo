import { ArrowRight, GitCompareArrows, Upload } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";

import { Mask, Money } from "@/components/app/money";
import { EmptyState, PageHeader, Section, StatCard } from "@/components/app/page-header";
import { Pill } from "@/components/app/pill";
import { StatusPill } from "@/components/app/status-pill";
import { loadCloseSnapshot } from "@/lib/close-data";
import { db } from "@/lib/db";
import type { Account, AccountPeriod, Entity, HygieneAlert, ID } from "@/lib/db/types";
import { formatUsd, maskAccount, periodLabel, plural } from "@/lib/format";
import { cn } from "@/lib/utils";

import { AlertList } from "./alert-list";
import { alertContext, formatWhen, loadCitedRows, toAlertView } from "./data";
import { sortAlerts } from "./model";
import { CheckDriftButton, RunAllReadyButton, RunTieoutButton } from "./tieout-buttons";

export const metadata: Metadata = { title: "Tie-out" };

// Covers "Run all that are ready" and the closed-month check.
export const maxDuration = 60;

interface MatchCounts {
  matched: number;
  mismatch: number;
  missing: number;
  qboOnly: number;
}

interface Row {
  account: Account;
  ap: AccountPeriod | null;
  counts: MatchCounts | null;
  alerts: number;
  critical: boolean;
  /** Statement and QBO balance are on file and the month is not verified. */
  ready: boolean;
  /** What stands between this account and a tie-out. */
  missing: string[];
}

export default async function TieoutPage() {
  const snap = await loadCloseSnapshot();
  const { ws } = snap;
  const period = ws.scope.period;
  const timezone = ws.settings.timezone;
  const store = await db();

  const aps = snap.accountPeriods.filter((ap) => ap.period === period);
  const apByAccount = new Map(aps.map((ap) => [ap.account_id, ap]));
  const matches = ws.entityIds.length > 0 ? await store.list("reconciliation_matches", { where: { entity_id: ws.entityIds, period } }) : [];

  const countsByAp = new Map<ID, MatchCounts>();
  for (const m of matches) {
    const c = countsByAp.get(m.account_period_id) ?? { matched: 0, mismatch: 0, missing: 0, qboOnly: 0 };
    if (m.discrepancy === "amount_mismatch") c.mismatch += 1;
    else if (m.discrepancy === "qbo_only") c.qboOnly += 1;
    else if (m.discrepancy) c.missing += 1;
    else c.matched += 1;
    countsByAp.set(m.account_period_id, c);
  }

  // An open alert sits on an account row when it is for this month, or is an
  // earlier closed month of that account that changed after it was reconciled.
  const onRow = (al: HygieneAlert) =>
    al.account_id !== null &&
    al.period !== null &&
    apByAccount.has(al.account_id) &&
    ws.includedAccounts.some((a) => a.id === al.account_id) &&
    (al.period === period || (al.kind === "closed_period_drift" && al.period < period));
  const rowAlerts = snap.alerts.filter(onRow);
  const otherAlerts = sortAlerts(snap.alerts.filter((al) => !onRow(al)));

  const rowsByEntity = new Map<ID, Row[]>();
  for (const account of ws.includedAccounts) {
    const ap = apByAccount.get(account.id) ?? null;
    const mine = rowAlerts.filter((al) => al.account_id === account.id);
    const missing: string[] = [];
    if (!ap || ap.ending_balance_cents === null) missing.push("No statement");
    if (!ap || ap.qbo_balance_cents === null) missing.push("No QBO balance");
    const row: Row = {
      account,
      ap,
      counts: ap ? (countsByAp.get(ap.id) ?? null) : null,
      alerts: mine.length,
      critical: mine.some((al) => al.severity === "critical"),
      ready: ap !== null && missing.length === 0 && ap.recon_status !== "verified",
      missing,
    };
    rowsByEntity.set(account.entity_id, [...(rowsByEntity.get(account.entity_id) ?? []), row]);
  }
  const rows = [...rowsByEntity.values()].flat();

  const ready = rows.filter((r) => r.ready).length;
  const ran = rows.filter((r) => r.ap?.tieout_run_at);
  const tied = ran.filter((r) => r.ap?.unexplained_cents === 0).length;
  const open = rows.filter((r) => r.ap && r.ap.unexplained_cents !== null && r.ap.unexplained_cents !== 0);
  const notRun = rows.filter((r) => !r.ap?.tieout_run_at);
  const waiting = notRun.filter((r) => !r.ready).length;
  const excludedAccounts = ws.accounts.filter((a) => a.is_excluded && ws.registry.entityById.get(a.entity_id)?.is_excluded === false);
  const excludedEntities = ws.entities.filter((e) => e.is_excluded);

  // Alerts that belong to no row above: entity-level ones, other months, accounts with no statement yet.
  const cited = await loadCitedRows(store, otherAlerts);
  const apKey = (accountId: ID, p: string) => `${accountId}:${p}`;
  const apIdByKey = new Map(snap.accountPeriods.map((ap) => [apKey(ap.account_id, ap.period), ap.id]));
  const otherByEntity = new Map<ID, HygieneAlert[]>();
  for (const al of otherAlerts) otherByEntity.set(al.entity_id, [...(otherByEntity.get(al.entity_id) ?? []), al]);

  return (
    <>
      <PageHeader
        title="Tie-out"
        eyebrow={`${ws.client ? ws.client.name : "All clients"} · ${periodLabel(period, { long: true })}`}
        description="Statement to QBO, account by account. Every difference is either explained by cited items or shown as unexplained, to the cent."
        actions={
          <>
            <CheckDriftButton />
            <RunAllReadyButton ready={ready} />
          </>
        }
      />

      <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard
          label="Tied out at $0.00"
          value={`${tied} of ${rows.length}`}
          tone={rows.length > 0 && tied === rows.length ? "ok" : "idle"}
          hint={`${plural(rows.length, "account")} in ${periodLabel(period)}`}
        />
        <StatCard
          label="With an unexplained amount"
          value={open.length}
          tone={open.length > 0 ? "bad" : "ok"}
          href={open.length === 1 && open[0].ap ? `/tieout/${open[0].ap.id}` : undefined}
          hint={
            open.length === 0
              ? "Nothing unexplained"
              : open.length === 1
                ? `${open[0].account.name} ${maskAccount(open[0].account.account_mask)}: ${formatUsd(open[0].ap?.unexplained_cents)}`
                : "Each amount is listed on its own row"
          }
        />
        <StatCard
          label="Tie-out not run"
          value={notRun.length}
          tone={notRun.length > 0 ? "warn" : "ok"}
          hint={notRun.length === 0 ? "Every account has been run" : `${ready} ready to run, ${waiting} waiting on a statement or a QBO balance`}
        />
        <StatCard
          label="Open hygiene alerts"
          value={snap.alerts.length}
          tone={snap.alerts.some((a) => a.severity === "critical") ? "bad" : snap.alerts.length > 0 ? "warn" : "ok"}
          hint={otherAlerts.length > 0 ? `${rowAlerts.length} on the rows below, ${otherAlerts.length} listed at the bottom` : "Counted on each row below"}
        />
      </div>

      {ws.includedEntities.length === 0 ? (
        <Section>
          <EmptyState icon={<GitCompareArrows />} title="No entities in scope" description="Pick a client in the top bar, or add entities and accounts first." />
        </Section>
      ) : null}

      <div className="space-y-6">
        {ws.includedEntities.map((entity) => (
          <EntityTable
            key={entity.id}
            entity={entity}
            rows={rowsByEntity.get(entity.id) ?? []}
            period={period}
            timezone={timezone}
            excluded={excludedAccounts.filter((a) => a.entity_id === entity.id)}
          />
        ))}

        {otherAlerts.length > 0 ? (
          <div className="space-y-3">
            <div>
              <h2 className="text-sm font-semibold">Other open alerts</h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Open hygiene alerts that do not sit on an account row above: entity-level findings and other months. Listed one entity at a time.
              </p>
            </div>
            {ws.includedEntities
              .filter((e) => otherByEntity.has(e.id))
              .map((entity) => {
                const list = otherByEntity.get(entity.id) ?? [];
                return (
                  <Section key={entity.id} title={entity.name} description={`${plural(list.length, "open alert")}`}>
                    <AlertList
                      alerts={list.map((al) => {
                        const account = al.account_id ? ws.registry.accountById.get(al.account_id) : undefined;
                        const apId = al.account_id && al.period ? apIdByKey.get(apKey(al.account_id, al.period)) : undefined;
                        return toAlertView(al, cited, {
                          timezone,
                          context: alertContext(al, entity, account),
                          href: apId ? `/tieout/${apId}` : null,
                        });
                      })}
                    />
                  </Section>
                );
              })}
          </div>
        ) : null}

        {excludedEntities.length > 0 ? (
          <p className="text-xs text-muted-foreground">
            Excluded and not reconciled here:{" "}
            {excludedEntities.map((e) => `${e.name}${e.exclusion_reason ? ` (${e.exclusion_reason})` : ""}`).join("; ")}.
          </p>
        ) : null}
      </div>
    </>
  );
}

// ---------------------------------------------------------------- one entity

function EntityTable({
  entity,
  rows,
  period,
  timezone,
  excluded,
}: {
  entity: Entity;
  rows: Row[];
  period: string;
  timezone: string;
  excluded: Account[];
}) {
  const open = rows.filter((r) => r.ap && r.ap.unexplained_cents !== null && r.ap.unexplained_cents !== 0).length;
  const tied = rows.filter((r) => r.ap?.tieout_run_at && r.ap.unexplained_cents === 0).length;
  return (
    <Section
      title={entity.name}
      description={`${plural(rows.length, "account")}, ${tied} tied out at $0.00`}
      actions={open > 0 ? <Pill tone="bad">{plural(open, "account")} with an unexplained amount</Pill> : null}
    >
      {rows.length === 0 ? (
        <div className="px-4 py-6 text-sm text-muted-foreground">No active accounts for this entity.</div>
      ) : (
        <>
          {/* Desktop: one table per entity. */}
          <div className="scroll-thin hidden overflow-x-auto md:block">
            <table className="w-full min-w-[1080px] text-[13px]">
              <thead>
                <tr className="border-b border-border bg-muted/40 text-left text-[11px] font-medium text-muted-foreground">
                  <th className="px-4 py-2 font-medium">Account</th>
                  <th className="px-2 py-2 font-medium">Status</th>
                  <th className="px-2 py-2 text-right font-medium">Statement</th>
                  <th className="px-2 py-2 text-right font-medium">QBO</th>
                  <th className="px-2 py-2 text-right font-medium">Difference</th>
                  <th className="px-2 py-2 text-right font-medium">Explained</th>
                  <th className="px-2 py-2 text-right font-medium">Unexplained</th>
                  <th className="px-2 py-2 text-right font-medium" title="Matched pairs, statement lines missing from QBO, rows in QBO only">
                    Matched / Missing / QBO only
                  </th>
                  <th className="px-2 py-2 text-right font-medium">Alerts</th>
                  <th className="px-2 py-2 font-medium">Feed</th>
                  <th className="px-4 py-2 text-right font-medium">Last run</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {rows.map((r) => (
                  <DesktopRow key={r.account.id} row={r} period={period} timezone={timezone} />
                ))}
              </tbody>
            </table>
          </div>

          {/* Mobile: the same rows, stacked. */}
          <ul className="divide-y divide-border md:hidden">
            {rows.map((r) => (
              <MobileRow key={r.account.id} row={r} period={period} timezone={timezone} />
            ))}
          </ul>
        </>
      )}
      {excluded.length > 0 ? (
        <div className="border-t border-border bg-muted/30 px-4 py-2 text-xs text-muted-foreground">
          Excluded, shown for reference and never reconciled here:{" "}
          {excluded.map((a) => `${a.name} ${maskAccount(a.account_mask)}${a.exclusion_reason ? ` (${a.exclusion_reason})` : ""}`).join("; ")}.
        </div>
      ) : null}
    </Section>
  );
}

function figures(r: Row) {
  const ap = r.ap;
  const difference = ap && ap.ending_balance_cents !== null && ap.qbo_balance_cents !== null ? ap.ending_balance_cents - ap.qbo_balance_cents : null;
  const ran = Boolean(ap?.tieout_run_at);
  const unexplained = ran ? (ap?.unexplained_cents ?? null) : null;
  // Difference minus unexplained: what the cited items account for.
  const explained = ran && difference !== null && unexplained !== null ? difference - unexplained : null;
  return { difference, unexplained, explained, ran };
}

function AccountName({ r }: { r: Row }) {
  const label = (
    <>
      <span className="font-medium text-foreground">{r.account.name}</span> <Mask last4={r.account.account_mask} />
    </>
  );
  return r.ap ? (
    <Link href={`/tieout/${r.ap.id}`} className="group inline-flex items-center gap-1 rounded underline-offset-4 hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none">
      <span>{label}</span>
      <ArrowRight aria-hidden className="size-3 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
    </Link>
  ) : (
    <span>{label}</span>
  );
}

function Feed({ account }: { account: Account }) {
  if (account.feed_status === "error") return <Pill tone="bad">Error {account.feed_error_code ?? "unknown"}</Pill>;
  if (account.feed_status === "disconnected") return <Pill tone="bad">Disconnected</Pill>;
  if (account.feed_status === "manual") return <span className="text-xs text-muted-foreground">Manual</span>;
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
      <span aria-hidden className="size-1.5 rounded-full bg-ok" />
      OK
    </span>
  );
}

function Unexplained({ r }: { r: Row }) {
  const { unexplained, ran, difference } = figures(r);
  if (unexplained !== null) return <Money cents={unexplained} variance className="font-semibold" />;
  if (!ran && difference !== null) return <span className="text-xs text-muted-foreground">Not run</span>;
  return <span className="text-xs text-muted-foreground">Not known</span>;
}

/** What to do next on a row: run it, or what is missing with a link to the vault. */
function NextStep({ r, period, timezone }: { r: Row; period: string; timezone: string }) {
  const label = `${r.account.name} ${maskAccount(r.account.account_mask)}`;
  if (r.ap?.recon_status === "verified") {
    return (
      <div className="flex flex-col items-end gap-1">
        <Pill tone="ok" dot>
          Verified
        </Pill>
        {r.ap.tieout_run_at ? <span className="num text-[11px] text-muted-foreground">{formatWhen(r.ap.tieout_run_at, timezone)}</span> : null}
      </div>
    );
  }
  if (r.ready && r.ap) {
    return (
      <div className="flex flex-col items-end gap-1">
        <RunTieoutButton accountPeriodId={r.ap.id} accountLabel={label} size="xs" variant="outline" label={r.ap.tieout_run_at ? "Run again" : "Run tie-out"} />
        <span className="num text-[11px] text-muted-foreground">{r.ap.tieout_run_at ? formatWhen(r.ap.tieout_run_at, timezone) : "Not run yet"}</span>
      </div>
    );
  }
  return (
    <div className="flex flex-col items-end gap-1">
      <span className="text-xs font-medium text-foreground/80">{r.missing.join(", ")}</span>
      <Link
        href={`/vault?period=${period}`}
        className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground underline underline-offset-2 hover:text-foreground"
      >
        <Upload aria-hidden className="size-3" />
        Upload in the vault
      </Link>
    </div>
  );
}

function AlertCount({ r }: { r: Row }) {
  if (r.alerts === 0) return <span className="num text-muted-foreground">0</span>;
  const pill = <Pill tone={r.critical ? "bad" : "warn"}>{r.alerts}</Pill>;
  return r.ap ? (
    <Link href={`/tieout/${r.ap.id}#alerts`} title={`${plural(r.alerts, "open alert")}`} className="rounded-full focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none">
      {pill}
    </Link>
  ) : (
    pill
  );
}

function DesktopRow({ row: r, period, timezone }: { row: Row; period: string; timezone: string }) {
  const f = figures(r);
  return (
    <tr data-account={r.account.name} className="align-top hover:bg-muted/30">
      <td className="px-4 py-2.5">
        <AccountName r={r} />
        <div className="text-[11px] text-muted-foreground">{r.account.institution}</div>
      </td>
      <td className="px-2 py-2.5">
        <StatusPill status={r.ap?.status ?? "not_started"} short />
      </td>
      <td className="px-2 py-2.5 text-right">
        <Money cents={r.ap?.ending_balance_cents} />
      </td>
      <td className="px-2 py-2.5 text-right">
        <Money cents={r.ap?.qbo_balance_cents} />
      </td>
      <td className="px-2 py-2.5 text-right">
        <Money cents={f.difference} />
      </td>
      <td className="px-2 py-2.5 text-right">
        <Money cents={f.explained} />
      </td>
      <td data-col="unexplained" className="px-2 py-2.5 text-right">
        <Unexplained r={r} />
      </td>
      <td className="num px-2 py-2.5 text-right">
        {r.counts ? (
          <>
            {r.counts.matched}
            <span className="text-muted-foreground"> / </span>
            <span className={cn(r.counts.missing > 0 && "text-warn")}>{r.counts.missing}</span>
            <span className="text-muted-foreground"> / </span>
            <span className={cn(r.counts.qboOnly > 0 && "text-warn")}>{r.counts.qboOnly}</span>
            {r.counts.mismatch > 0 ? <div className="text-[11px] text-bad">{plural(r.counts.mismatch, "amount mismatch", "amount mismatches")}</div> : null}
          </>
        ) : (
          <span className="text-muted-foreground">&nbsp;</span>
        )}
      </td>
      <td className="px-2 py-2.5 text-right">
        <AlertCount r={r} />
      </td>
      <td className="px-2 py-2.5">
        <Feed account={r.account} />
      </td>
      <td className="px-4 py-2.5 text-right">
        <NextStep r={r} period={period} timezone={timezone} />
      </td>
    </tr>
  );
}

function MobileRow({ row: r, period, timezone }: { row: Row; period: string; timezone: string }) {
  const f = figures(r);
  return (
    <li data-account={r.account.name} className="space-y-2 px-4 py-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 text-sm">
          <AccountName r={r} />
          <div className="text-[11px] text-muted-foreground">{r.account.institution}</div>
        </div>
        <StatusPill status={r.ap?.status ?? "not_started"} short />
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-[13px]">
        <Pair label="Statement">
          <Money cents={r.ap?.ending_balance_cents} />
        </Pair>
        <Pair label="QBO">
          <Money cents={r.ap?.qbo_balance_cents} />
        </Pair>
        <Pair label="Difference">
          <Money cents={f.difference} />
        </Pair>
        <Pair label="Explained">
          <Money cents={f.explained} />
        </Pair>
        <Pair label="Unexplained">
          <Unexplained r={r} />
        </Pair>
        <Pair label="Alerts">
          <AlertCount r={r} />
        </Pair>
      </dl>
      {r.counts ? (
        <div className="num text-xs text-muted-foreground">
          {r.counts.matched} matched, {r.counts.missing} missing from QBO, {r.counts.qboOnly} in QBO only
          {r.counts.mismatch > 0 ? `, ${plural(r.counts.mismatch, "amount mismatch", "amount mismatches")}` : ""}
        </div>
      ) : null}
      <div className="flex items-end justify-between gap-3">
        <Feed account={r.account} />
        <NextStep r={r} period={period} timezone={timezone} />
      </div>
    </li>
  );
}

function Pair({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-right">{children}</dd>
    </div>
  );
}
