import { ArrowRight, FileWarning, History, MousePointerClick, RefreshCw, Sparkles, Upload } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { Mask, Money } from "@/components/app/money";
import { PageHeader, Section } from "@/components/app/page-header";
import { Callout, Pill } from "@/components/app/pill";
import { StatusPill } from "@/components/app/status-pill";
import { Button } from "@/components/ui/button";
import { loadWorkspace } from "@/lib/data";
import { db } from "@/lib/db";
import { HOLD_PENDING } from "@/lib/engine/close";
import { addMonths, formatDate, formatUsd, maskAccount, periodLabel, plural } from "@/lib/format";
import { llmAvailable } from "@/lib/llm/client";

import { AlertList } from "../alert-list";
import { buildGrid, claudeCanImprove, formatWhen, lineKey, lineRef, loadCitedRows, loadTieoutData, qboRef, toAlertView, txnKey } from "../data";
import { proofCounts, proofSentence, proofState, sortAlerts, type JobView } from "../model";
import { RunTieoutButton } from "../tieout-buttons";
import { JumpLink, TieoutWorkspaceProvider } from "../workspace-context";
import { HoldSuggestionsPanel, LeadsPanel } from "./claude-panels";
import { CutoffForm } from "./cutoff-form";
import { ProofStrip } from "./proof-strip";
import { SideBySide } from "./side-by-side";
import { WaterfallCard } from "./waterfall";

export const metadata: Metadata = { title: "Tie-out" };

// Covers the server actions used on this page, including the Claude steps.
export const maxDuration = 60;

export default async function TieoutDetailPage({ params }: { params: Promise<{ accountPeriodId: string }> }) {
  const { accountPeriodId } = await params;
  const [ws, store] = await Promise.all([loadWorkspace(), db()]);
  const data = await loadTieoutData(store, accountPeriodId);
  if (!data) notFound();
  const { ap, account, entity, lines, txns, waterfall } = data;
  const timezone = ws.settings.timezone;

  const docIds = [...new Set([ap.statement_document_id, ...txns.filter((t) => t.period === ap.period).map((t) => t.document_id)].filter((id): id is string => Boolean(id)))];
  const [holds, accountAlerts, docs, jobs, edits] = await Promise.all([
    store.list("hold_items", { where: { account_id: account.id, period: ap.period } }),
    store.list("hygiene_alerts", { where: { account_id: account.id } }),
    docIds.length > 0 ? store.list("documents", { where: { id: docIds } }) : Promise.resolve([]),
    store.list("jobs", { where: { kind: "categorize", account_id: account.id, period: ap.period }, orderBy: "created_at", ascending: false, limit: 1 }),
    store.list("audit_logs", { where: { subject_id: ap.id, action: "tieout.cutoff" }, orderBy: "created_at", ascending: false, limit: 1 }),
  ]);

  // ---- figures
  const tieoutRun = ap.tieout_run_at !== null;
  const state = proofState(waterfall, tieoutRun);
  const counts = proofCounts(waterfall);
  const unexplained = waterfall.unexplained_cents;
  const foot = waterfall.statement_foot_variance_cents;
  const excluded = account.is_excluded || entity.is_excluded;
  const verified = ap.recon_status === "verified";
  const hasStatement = ap.ending_balance_cents !== null && lines.length > 0;
  const hasQbo = ap.qbo_balance_cents !== null;
  const canRun = hasStatement && hasQbo && !excluded && !verified;

  // ---- citations for the two balances
  const statementDoc = docs.find((d) => d.id === ap.statement_document_id);
  const qboDocs = docs.filter((d) => d.id !== ap.statement_document_id);
  const statementCite = statementDoc
    ? `${statementDoc.file_name}${ap.statement_end_date ? `, ending ${formatDate(ap.statement_end_date)}` : ""}`
    : ap.statement_end_date
      ? `Statement ending ${formatDate(ap.statement_end_date, { year: true })}`
      : "No statement on file";
  const qboCite = !hasQbo
    ? "No QBO balance on file"
    : qboDocs.length > 0
      ? `${qboDocs.map((d) => d.file_name).join(", ")}${ap.statement_end_date ? `, as of ${formatDate(ap.statement_end_date)}` : ""}`
      : `QBO register${ap.statement_end_date ? ` as of ${formatDate(ap.statement_end_date)}` : ""}`;

  // ---- side-by-side rows and staleness
  const grid = buildGrid(data, holds);
  const lastEdit = edits[0] ?? null;
  const stale = [...grid.stale];
  if (lastEdit && ap.tieout_run_at && Date.parse(lastEdit.created_at) > Date.parse(ap.tieout_run_at)) {
    stale.unshift("the feed cutoff or QBO balance was edited after the last run");
  }

  // ---- alerts: this month, plus earlier closed months of this account that changed afterwards
  const driftFrom = addMonths(ap.period, -12);
  const alerts = sortAlerts(
    accountAlerts.filter(
      (a) => a.period === ap.period || (a.kind === "closed_period_drift" && a.period !== null && a.period < ap.period && a.period >= driftFrom),
    ),
  );
  const rowKeys = new Set<string>([...lines.map((l) => lineKey(l.id)), ...txns.map((t) => txnKey(t.id))]);
  const cited = await loadCitedRows(store, alerts, { lines, txns });
  const alertViews = alerts.map((a) =>
    toAlertView(a, cited, {
      timezone,
      rowKeys,
      otherMonth: a.period && a.period !== ap.period ? periodLabel(a.period) : null,
    }),
  );
  const openAlerts = alerts.filter((a) => a.status === "open").length;
  const driftAlerts = alerts.filter((a) => a.kind === "closed_period_drift" && a.status !== "resolved");

  // ---- holds and Claude
  const pendingHolds = holds.filter((h) => HOLD_PENDING.includes(h.status)).length;
  const llm = llmAvailable();
  const job: JobView | null = jobs[0] ? { id: jobs[0].id, status: jobs[0].status, total: jobs[0].total, done: jobs[0].done, error: jobs[0].error } : null;
  const refKeys: Record<string, string> = {};
  for (const l of lines) refKeys[lineRef(l)] = lineKey(l.id);
  for (const t of txns) refKeys[qboRef(t)] = txnKey(t.id);

  const accountLabel = `${account.name} ${maskAccount(account.account_mask)}`;
  const holdsHref = `/holds?account=${account.id}&period=${ap.period}`;
  const vaultHref = `/vault?period=${ap.period}`;

  const inputs = (
    <Section title="Feed cutoff and QBO balance" description="The two inputs the statement cannot supply." className="scroll-mt-20">
      <div id="inputs" className="scroll-mt-24">
        <dl className="grid border-b border-border text-sm sm:grid-cols-3 sm:divide-x sm:divide-border">
          <div className="px-4 py-2.5">
            <dt className="text-xs text-muted-foreground">Feed cutoff</dt>
            <dd className="num mt-0.5">{ap.feed_cutoff_date ? formatDate(ap.feed_cutoff_date, { year: true }) : "Not set"}</dd>
          </div>
          <div className="border-t border-border px-4 py-2.5 sm:border-t-0">
            <dt className="text-xs text-muted-foreground">QBO balance{ap.statement_end_date ? ` as of ${formatDate(ap.statement_end_date)}` : ""}</dt>
            <dd className="mt-0.5">{hasQbo ? <Money cents={ap.qbo_balance_cents} symbol /> : <span className="text-muted-foreground">Not on file</span>}</dd>
          </div>
          <div className="border-t border-border px-4 py-2.5 sm:border-t-0">
            <dt className="text-xs text-muted-foreground">Bank feed</dt>
            <dd className="mt-0.5 flex flex-wrap items-center gap-1.5">
              <FeedPill status={account.feed_status} code={account.feed_error_code} />
              {account.feed_last_synced_on ? (
                <span className="text-xs text-muted-foreground">last synced {formatDate(account.feed_last_synced_on)}</span>
              ) : null}
            </dd>
          </div>
        </dl>
        <div className="border-b border-border px-4 py-2 text-xs text-muted-foreground">
          Source of the QBO balance: {qboCite}.{lastEdit ? ` Last edited here by ${lastEdit.actor}, ${formatWhen(lastEdit.created_at, timezone)}.` : ""}
        </div>
        <CutoffForm
          key={`${ap.feed_cutoff_date ?? ""}:${ap.qbo_balance_cents ?? ""}`}
          accountPeriodId={ap.id}
          cutoff={ap.feed_cutoff_date}
          qboBalanceCents={ap.qbo_balance_cents}
          isCard={account.account_type === "credit_card"}
          locked={
            excluded
              ? "This account is excluded, so its tie-out inputs are not edited here."
              : verified
                ? "This month is verified at $0.00. The cutoff and the QBO balance are locked with it."
                : null
          }
          statementEnd={ap.statement_end_date ? formatDate(ap.statement_end_date) : null}
        />
      </div>
    </Section>
  );

  return (
    <TieoutWorkspaceProvider>
      <PageHeader
        eyebrow={
          <span className="flex flex-wrap items-center gap-1.5">
            <Link href="/tieout" className="underline-offset-4 hover:text-foreground hover:underline">
              Tie-out
            </Link>
            <span aria-hidden>/</span>
            <span>{entity.name}</span>
          </span>
        }
        title={
          <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <span>{account.name}</span>
            <Mask last4={account.account_mask} className="text-lg font-medium" />
            <StatusPill status={ap.status} />
          </span>
        }
        description={
          <>
            {periodLabel(ap.period, { long: true })}
            {ap.statement_start_date && ap.statement_end_date
              ? `. Statement period ${formatDate(ap.statement_start_date, { year: true })} to ${formatDate(ap.statement_end_date, { year: true })}`
              : ". No statement period on file"}
            {ap.tieout_run_at ? `. Last run ${formatWhen(ap.tieout_run_at, timezone)}` : ". Tie-out not run yet"}.
          </>
        }
        actions={
          <>
            <Button asChild variant="outline">
              <Link href={holdsHref}>
                Review {plural(pendingHolds, "hold")}
                <ArrowRight data-icon="inline-end" />
              </Link>
            </Button>
            <Button asChild variant="outline">
              <Link href="/runner">
                <MousePointerClick data-icon="inline-start" />
                Open runner
              </Link>
            </Button>
            {canRun ? <RunTieoutButton accountPeriodId={ap.id} accountLabel={accountLabel} /> : null}
          </>
        }
      />

      <div className="space-y-6">
        {excluded ? (
          <Callout tone="idle" title="Excluded account">
            {account.exclusion_reason ?? entity.exclusion_reason ?? "This account is excluded."} It is shown for reference and is never swept into a close or a
            total.
          </Callout>
        ) : null}

        <ProofStrip
          state={state}
          statementCents={waterfall.statement_ending_cents}
          qboCents={waterfall.qbo_balance_cents}
          differenceCents={waterfall.difference_cents}
          explainedCents={waterfall.explained_cents}
          unexplainedCents={unexplained}
          cited={counts.cited}
          sentence={proofSentence(waterfall, tieoutRun)}
          statementCite={statementCite}
          qboCite={qboCite}
        />

        {unexplained !== null && unexplained !== 0 ? (
          <section id="unexplained" aria-label="Unexplained amount" className="card-surface scroll-mt-20 overflow-hidden border-bad-line">
            <div className="border-b border-bad-line bg-bad-soft px-4 py-3">
              <h2 className="text-sm font-semibold text-bad">
                <span className="num">{formatUsd(unexplained)}</span> is unexplained
              </h2>
              <p className="mt-1 max-w-4xl text-sm text-pretty text-foreground/80">
                {tieoutRun
                  ? "No cited item accounts for it. It stays here, to the cent, until the cause is found and fixed at its source. Nothing on this page can adjust it away, and it must not be absorbed with an entry in this month."
                  : "The tie-out has not been run, so the whole difference between the statement and QBO is unexplained. Run it to match the two line by line."}
              </p>
            </div>
            {tieoutRun ? (
              <div className="space-y-3 p-4">
                <div>
                  <h3 className="text-xs font-semibold text-muted-foreground">Already on file</h3>
                  {driftAlerts.length > 0 ? (
                    <ul className="mt-1.5 space-y-2">
                      {driftAlerts.map((a) => {
                        const same = a.amount_cents !== null && Math.abs(a.amount_cents) === Math.abs(unexplained);
                        return (
                          <li key={a.id} className="flex items-start gap-2.5 rounded-lg border border-bad-line bg-bad-soft/50 p-3">
                            <History aria-hidden className="mt-0.5 size-4 shrink-0 text-bad" />
                            <div className="min-w-0 text-sm">
                              <div className="font-semibold">
                                Closed-period drift: {a.period ? periodLabel(a.period, { long: true }) : "an earlier month"} was changed after it was reconciled
                              </div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-foreground/80">
                                {a.amount_cents !== null ? (
                                  <span>
                                    Change on file: <Money cents={a.amount_cents} symbol className="font-semibold text-foreground" />
                                  </span>
                                ) : null}
                                {same ? <Pill tone="bad">Same amount as the unexplained balance</Pill> : null}
                              </div>
                              <p className="mt-1 text-foreground/80">
                                A change to a closed month carries into every later balance. Restore that month in QBO. Do not absorb it here.{" "}
                                <JumpLink to="alerts" className="font-medium text-foreground">
                                  See the alert
                                </JumpLink>
                              </p>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <p className="mt-1 text-sm text-muted-foreground">
                      Nothing on file points to a cause yet. Check the hygiene alerts below, then the rows that are in QBO only or mismatched.
                    </p>
                  )}
                </div>
                <LeadsPanel accountPeriodId={ap.id} llm={llm} unexplainedCents={unexplained} refKeys={refKeys} />
              </div>
            ) : null}
          </section>
        ) : null}

        {stale.length > 0 && canRun ? (
          <Callout tone="warn" icon={<RefreshCw />} title="Run the tie-out again">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="min-w-0 flex-1 basis-64">
                The stored result is out of date: {stale.join("; ")}. The figures above use the balances on file now, but the matches are from the last
                run.
              </p>
              <RunTieoutButton accountPeriodId={ap.id} accountLabel={accountLabel} size="sm" label="Run tie-out again" />
            </div>
          </Callout>
        ) : null}

        {foot !== null && foot !== 0 ? (
          <Callout tone="bad" icon={<FileWarning />} title={`The statement parse is incomplete by exactly ${formatUsd(foot)}`}>
            The statement&apos;s own lines do not add up to its printed balances: opening {formatUsd(ap.opening_balance_cents)} plus{" "}
            {plural(lines.length, "line")} should reach the ending balance of {formatUsd(ap.ending_balance_cents)}, and they miss it by {formatUsd(foot)}. A
            line was missed or misread in the upload. Check the statement in the{" "}
            <Link href={vaultHref} className="font-medium underline underline-offset-2">
              vault
            </Link>{" "}
            before relying on this tie-out.
          </Callout>
        ) : null}

        {!excluded && (!hasStatement || !hasQbo) ? (
          <Callout tone="idle" icon={<Upload />} title="Not ready to tie out">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="min-w-0 flex-1 basis-64">
                {!hasStatement && !hasQbo
                  ? "The statement and the QBO Transaction Detail export are both missing for this month."
                  : !hasStatement
                    ? "The bank or card statement for this month has not been uploaded."
                    : "There is no QBO balance for this month. Upload the QBO Transaction Detail export, or enter the register balance under Feed cutoff and QBO balance."}
                {account.feed_status === "error" ? ` The bank feed is reporting Error ${account.feed_error_code ?? "unknown"}.` : ""}
              </p>
              <Button asChild size="sm" variant="outline">
                <Link href={vaultHref}>
                  <Upload data-icon="inline-start" />
                  Open the vault
                </Link>
              </Button>
            </div>
          </Callout>
        ) : null}

        <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_24rem]">
          <div className="min-w-0 space-y-6">
            <WaterfallCard waterfall={waterfall} statementCite={statementCite} qboCite={qboCite} tieoutRun={tieoutRun} />
            {inputs}
          </div>

          <div className="min-w-0 space-y-6">
            <Section
              title="Hygiene alerts"
              description={
                alerts.length === 0 ? "None for this account and month." : `${openAlerts} open of ${alerts.length}. Alerts are kept on file, never deleted.`
              }
              className="scroll-mt-20"
            >
              <div id="alerts" className="scroll-mt-24">
                <AlertList alerts={alertViews} empty="No hygiene alerts for this account and month." />
              </div>
            </Section>

            <Section
              title={
                <span className="flex items-center gap-1.5">
                  <Sparkles aria-hidden className="size-4 text-ai" />
                  Hold suggestions
                </span>
              }
              description={`${plural(pendingHolds, "hold")} pending on this account for ${periodLabel(ap.period)}.`}
              actions={
                <Link href={holdsHref} className="text-xs font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
                  Review holds
                </Link>
              }
            >
              <HoldSuggestionsPanel accountPeriodId={ap.id} llm={llm} eligible={holds.filter(claudeCanImprove).length} job={job} />
            </Section>
          </div>
        </div>

        <SideBySide
          rows={grid.rows}
          accountId={account.id}
          period={ap.period}
          cutoff={ap.feed_cutoff_date ? formatDate(ap.feed_cutoff_date, { year: true }) : null}
          tieoutRun={tieoutRun}
        />
      </div>
    </TieoutWorkspaceProvider>
  );
}

function FeedPill({ status, code }: { status: "ok" | "error" | "disconnected" | "manual"; code: string | null }) {
  if (status === "error") return <Pill tone="bad">Error {code ?? "unknown"}</Pill>;
  if (status === "disconnected") return <Pill tone="bad">Disconnected</Pill>;
  if (status === "manual") return <Pill tone="idle">Manual uploads</Pill>;
  return (
    <Pill tone="ok" dot>
      Connected
    </Pill>
  );
}
