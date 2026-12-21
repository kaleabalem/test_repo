import { ArrowRight, ClipboardPaste, Hand, MousePointerClick, ShieldCheck } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";

import { Mask, Money } from "@/components/app/money";
import { EmptyState, PageHeader, Section, StatCard } from "@/components/app/page-header";
import { Callout, Pill } from "@/components/app/pill";
import { loadCloseSnapshot } from "@/lib/close-data";
import { db } from "@/lib/db";
import type { Account, AccountPeriod, DocumentRow, Entity, HoldItem, QboActionBatch, StatementLine } from "@/lib/db/types";
import {
  BATCH_UNVERIFIED,
  clampBatchSize,
  clearedBreakdown,
  isReconDifferenceNote,
  buildReconPrompt,
  planBatches,
  qboAccountName,
  qboCompanyName,
  reconParams,
  reconReadiness,
} from "@/lib/engine/chrome";
import { formatDate, formatTimestamp, formatUsd, maskAccount, periodLabel, plural, truncate } from "@/lib/format";

import { CreateBatchesButton } from "./create-batches-button";
import { ReconControls } from "./recon-controls";
import { BatchStatusPill, ReconStatusPill } from "./status";

export const metadata: Metadata = { title: "Chrome Runner" };

const ACCOUNT_TYPE: Record<Account["account_type"], string> = {
  checking: "Checking",
  savings: "Savings",
  credit_card: "Credit card",
  wallet: "Wallet",
  loan: "Loan",
  other: "Account",
};

const HOW_TO = [
  {
    icon: ShieldCheck,
    title: "Approve a batch",
    body: "Create batches from approved holds, check each line and the control totals, then approve. Nothing is released to Claude for Chrome before you do.",
  },
  {
    icon: MousePointerClick,
    title: "Run it in QBO",
    body: "Open the QBO company in Chrome, copy the batch prompt and paste it into Claude for Chrome. It does only those lines and stops on any mismatch.",
  },
  {
    icon: ClipboardPaste,
    title: "Paste the run report back",
    body: "Claude for Chrome ends with a ZEMA RUN REPORT. Paste it into the batch. When its count and sum equal the control totals, mark the batch Verified in QBO.",
  },
];

interface AccountView {
  account: Account;
  ap: AccountPeriod | null;
  waiting: HoldItem[];
  batches: QboActionBatch[];
  statementLines: StatementLine[];
}

/** Accounts with something to run first, then those still to reconcile, then the finished ones. */
function workRank(v: AccountView): number {
  if (v.waiting.length > 0 || v.batches.some((b) => BATCH_UNVERIFIED.includes(b.status))) return 0;
  if (v.ap?.recon_status === "ready" || v.ap?.recon_status === "in_progress") return 1;
  if (v.ap && v.ap.recon_status !== "verified") return 2;
  return 3;
}

export default async function RunnerPage() {
  const snap = await loadCloseSnapshot();
  const { ws } = snap;
  const period = ws.scope.period;
  const tz = ws.settings.timezone;
  const store = await db();

  const aps = snap.accountPeriods.filter((ap) => ap.period === period);
  const docIds = [...new Set(aps.map((ap) => ap.recon_document_id).filter((id): id is string => Boolean(id)))];
  const [statementLines, docs] = await Promise.all([
    ws.entityIds.length > 0 ? store.list("statement_lines", { where: { entity_id: ws.entityIds, period } }) : [],
    docIds.length > 0 ? store.list("documents", { where: { id: docIds } }) : [],
  ]);
  const docById = new Map(docs.map((d) => [d.id, d]));

  // One group per QBO company, one block per account. Entities and accounts are never mixed.
  const groups = ws.includedEntities
    .map((entity) => {
      const accounts: AccountView[] = ws.includedAccounts
        .filter((a) => a.entity_id === entity.id)
        .map((account) => ({
          account,
          ap: aps.find((ap) => ap.account_id === account.id && ap.entity_id === entity.id) ?? null,
          waiting: snap.holds
            .filter((h) => h.account_id === account.id && h.entity_id === entity.id && h.status === "approved")
            .sort((a, b) => a.txn_date.localeCompare(b.txn_date) || a.bank_description.localeCompare(b.bank_description)),
          batches: snap.batches
            .filter((b) => b.account_id === account.id && b.entity_id === entity.id)
            .sort((a, b) => a.batch_no - b.batch_no),
          statementLines: statementLines.filter((l) => l.account_id === account.id && l.entity_id === entity.id),
        }));
      accounts.sort((a, b) => workRank(a) - workRank(b) || a.account.name.localeCompare(b.account.name));
      return { entity, accounts };
    })
    .filter((g) => g.accounts.length > 0)
    // Companies with something to run come first, then the ones still to reconcile.
    .sort((a, b) => workRank(a.accounts[0]) - workRank(b.accounts[0]) || a.entity.name.localeCompare(b.entity.name));

  const views = groups.flatMap((g) => g.accounts);
  const waitingLines = views.reduce((s, v) => s + v.waiting.length, 0);
  const waitingAccounts = views.filter((v) => v.waiting.length > 0).length;
  const allBatches = views.flatMap((v) => v.batches);
  const count = (status: QboActionBatch["status"]) => allBatches.filter((b) => b.status === status).length;
  const openBatches = allBatches.filter((b) => BATCH_UNVERIFIED.includes(b.status)).length;
  const withStatement = views.filter((v) => v.ap !== null);
  const reconVerified = withStatement.filter((v) => v.ap?.recon_status === "verified").length;
  const reconOpen = withStatement.filter((v) => v.ap?.recon_status === "ready" || v.ap?.recon_status === "in_progress").length;

  return (
    <>
      <PageHeader
        eyebrow={periodLabel(period, { long: true })}
        title="Chrome Runner"
        description="Your approved decisions, turned into small exact batches that Claude for Chrome carries out in QBO, and the record that each one was verified."
      />

      <Section
        title="How to use this with Claude for Chrome"
        description="QBO's API cannot categorize bank-feed lines or reconcile, so those clicks happen in your own browser."
      >
        <ol className="grid gap-px bg-border md:grid-cols-3">
          {HOW_TO.map((step, i) => (
            <li key={step.title} className="flex gap-3 bg-card p-4">
              <span className="num flex size-6 shrink-0 items-center justify-center rounded-full bg-ai-soft text-xs font-semibold text-ai">
                {i + 1}
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-sm font-semibold">
                  <step.icon className="size-4 text-ai" aria-hidden />
                  {step.title}
                </div>
                <p className="mt-1 text-[13px] text-muted-foreground">{step.body}</p>
              </div>
            </li>
          ))}
        </ol>
      </Section>

      <Callout tone="idle" icon={<Hand />} title="ZEMA Close never signs in to QBO" className="mt-4">
        It writes the instructions and checks the report. Approving, running, and marking a batch or a reconciliation verified are
        each your own click, and each one is written to the audit log.
      </Callout>

      <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard
          label="Approved lines to batch"
          value={waitingLines}
          hint={waitingLines === 0 ? "Every approved line is in a batch" : `Waiting in ${plural(waitingAccounts, "account")}`}
          tone={waitingLines > 0 ? "ai" : "idle"}
        />
        <StatCard
          label="Batches to run"
          value={openBatches}
          hint={
            openBatches === 0
              ? "Nothing waiting for Claude for Chrome"
              : `${count("draft")} draft, ${count("approved")} ready, ${count("in_progress")} in progress`
          }
          tone={openBatches > 0 ? "ai" : "idle"}
        />
        <StatCard
          label="Batches verified in QBO"
          value={
            <>
              {count("verified")}
              <span className="text-base font-medium text-muted-foreground"> / {allBatches.length}</span>
            </>
          }
          hint={count("failed") > 0 ? `${plural(count("failed"), "batch", "batches")} failed` : "Control totals matched"}
          tone={count("failed") > 0 ? "bad" : allBatches.length > 0 && count("verified") === allBatches.length ? "ok" : "idle"}
        />
        <StatCard
          label="Reconciliations verified"
          value={
            <>
              {reconVerified}
              <span className="text-base font-medium text-muted-foreground"> / {withStatement.length}</span>
            </>
          }
          hint={reconOpen > 0 ? `${plural(reconOpen, "account")} ready or in progress` : "At exactly $0.00 difference"}
          tone={withStatement.length > 0 && reconVerified === withStatement.length ? "ok" : reconOpen > 0 ? "ai" : "idle"}
        />
      </div>

      <div className="mt-6 space-y-6">
        {groups.length === 0 ? (
          <Section>
            <EmptyState
              icon={<MousePointerClick />}
              title="No accounts in scope"
              description="Add a client and its accounts, or choose another client in the top bar."
            />
          </Section>
        ) : (
          groups.map(({ entity, accounts }) => (
            <EntityGroup
              key={entity.id}
              entity={entity}
              clientCode={ws.scope.clientId === null ? (ws.registry.clientById.get(entity.client_id)?.code ?? null) : null}
              accounts={accounts}
              period={period}
              holds={snap.holds}
              batches={snap.batches}
              defaultBatchSize={ws.settings.default_batch_size}
              docById={docById}
              stamp={(ts) => formatTimestamp(ts, tz)}
            />
          ))
        )}
      </div>
    </>
  );
}

/** One QBO company. Its accounts are listed one under the other, never merged with another entity's. */
function EntityGroup({
  entity,
  clientCode,
  accounts,
  period,
  holds,
  batches,
  defaultBatchSize,
  docById,
  stamp,
}: {
  entity: Entity;
  clientCode: string | null;
  accounts: AccountView[];
  period: string;
  holds: HoldItem[];
  batches: QboActionBatch[];
  defaultBatchSize: number;
  docById: Map<string, DocumentRow>;
  stamp: (ts: string) => string;
}) {
  const waiting = accounts.reduce((s, v) => s + v.waiting.length, 0);
  const open = accounts.flatMap((v) => v.batches).filter((b) => BATCH_UNVERIFIED.includes(b.status)).length;
  const batchSize = clampBatchSize(entity.posting_rules.batch_size, defaultBatchSize);

  return (
    <Section
      title={
        <span className="flex flex-wrap items-center gap-2">
          {entity.name}
          {clientCode ? <span className="num text-[11px] font-medium text-muted-foreground">{clientCode}</span> : null}
        </span>
      }
      description={
        entity.qbo_company_name
          ? `QBO company: ${qboCompanyName(entity)}. Batches of up to ${batchSize} lines. ${
              entity.posting_rules.blank_vendor_on_feed ? "Vendor/Payee stays blank on feed lines." : "Vendor/Payee is selected on feed lines."
            }`
          : "No QBO company name on file for this entity"
      }
      actions={
        <>
          {waiting > 0 ? (
            <Pill tone="ai" dot>
              {waiting} to batch
            </Pill>
          ) : null}
          {open > 0 ? <Pill tone="ai">{plural(open, "batch", "batches")} open</Pill> : null}
        </>
      }
      bodyClassName="divide-y divide-border"
    >
      {accounts.map((view) => (
        <AccountBlock
          key={view.account.id}
          entity={entity}
          view={view}
          period={period}
          batchSize={batchSize}
          holds={holds}
          batches={batches}
          docById={docById}
          stamp={stamp}
        />
      ))}
    </Section>
  );
}

function AccountBlock({
  entity,
  view,
  period,
  batchSize,
  holds,
  batches,
  docById,
  stamp,
}: {
  entity: Entity;
  view: AccountView;
  period: string;
  batchSize: number;
  holds: HoldItem[];
  batches: QboActionBatch[];
  docById: Map<string, DocumentRow>;
  stamp: (ts: string) => string;
}) {
  const { account, waiting } = view;
  const label = `${entity.short_name} ${account.name} ${maskAccount(account.account_mask)}`;
  const planned = planBatches(waiting, batchSize);
  const waitingSum = waiting.reduce((s, h) => s + h.amount_cents, 0);
  const shown = waiting.slice(0, 6);

  return (
    <div className="p-4" data-runner-account={account.id}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h3 className="text-sm font-semibold">{account.name}</h3>
        <Mask last4={account.account_mask} className="text-[13px]" />
        <span className="text-xs text-muted-foreground">
          {ACCOUNT_TYPE[account.account_type]}
          {account.qbo_account_name ? `, in QBO as ${qboAccountName(account)}` : ""}
        </span>
      </div>

      <div className="mt-3 grid items-start gap-4 xl:grid-cols-2">
        <div className="min-w-0 space-y-3">
          <div className="text-xs font-medium text-muted-foreground">Bank feed batches</div>

          {waiting.length > 0 ? (
            <div className="rounded-lg border border-ai-line bg-ai-soft/60 p-3" data-waiting-holds={account.id}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 text-[13px]">
                  <span className="font-semibold text-ai">{plural(waiting.length, "approved line")} waiting to be batched</span>
                  <span className="text-foreground/80">
                    , <span className="num">{formatUsd(waitingSum)}</span> in total. Makes{" "}
                    {plural(planned.length, "draft batch", "draft batches")} of up to {batchSize} lines.
                  </span>
                </div>
                <CreateBatchesButton accountId={account.id} period={period} label={label} />
              </div>
              <ul className="mt-2 divide-y divide-ai-line/60 text-[13px]">
                {shown.map((h) => (
                  <li key={h.id} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-baseline gap-x-3 py-1.5">
                    <span className="num text-muted-foreground">{formatDate(h.txn_date)}</span>
                    <span className="min-w-0">
                      <span className="block truncate">{h.bank_description}</span>
                      <span className="block truncate text-xs text-muted-foreground">{h.decided_category ?? "No category"}</span>
                    </span>
                    <Money cents={h.amount_cents} />
                  </li>
                ))}
              </ul>
              {waiting.length > shown.length ? (
                <p className="mt-1 text-xs text-muted-foreground">And {plural(waiting.length - shown.length, "more line")}.</p>
              ) : null}
            </div>
          ) : null}

          {view.batches.length > 0 ? (
            <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
              {view.batches.map((b) => (
                <li key={b.id}>
                  <Link
                    href={`/runner/${b.id}`}
                    className="group flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5 transition-colors hover:bg-accent/60 focus-visible:bg-accent/60 focus-visible:outline-none"
                    data-batch-link={b.id}
                  >
                    <span className="text-sm font-medium">Batch {b.batch_no}</span>
                    <BatchStatusPill status={b.status} />
                    <span className="text-[13px] text-muted-foreground">
                      {plural(b.control_count, "line")}, control total{" "}
                      <span className="num text-foreground">{formatUsd(b.control_sum_cents)}</span>
                    </span>
                    <span className="ml-auto flex items-center gap-1 text-xs font-medium text-muted-foreground group-hover:text-foreground">
                      {b.status === "draft" ? "Review and approve" : b.status === "verified" || b.status === "failed" ? "View" : "Open runner"}
                      <ArrowRight className="size-3.5" />
                    </span>
                    <span className="w-full text-xs text-muted-foreground">{batchLine(b, stamp)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          ) : null}

          {waiting.length === 0 && view.batches.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">
              No approved lines and no batches for {periodLabel(period)}. Lines you approve in the Hold Queue appear here.
            </p>
          ) : null}
        </div>

        <ReconCard entity={entity} view={view} label={label} holds={holds} batches={batches} docById={docById} stamp={stamp} />
      </div>
    </div>
  );
}

function batchLine(b: QboActionBatch, stamp: (ts: string) => string): string {
  switch (b.status) {
    case "draft":
      return "Not released. Check the lines, then approve the batch.";
    case "approved":
      return `Approved by ${b.approved_by ?? "the CPA"}${b.approved_at ? ` on ${stamp(b.approved_at)}` : ""}. Copy the prompt and run it in QBO.`;
    case "in_progress":
      return `Running since ${b.started_at ? stamp(b.started_at) : "it was started"}. Paste the run report to verify it.`;
    case "verified":
      return `Verified by ${b.verified_by ?? "the CPA"}${b.verified_at ? ` on ${stamp(b.verified_at)}` : ""}. ${truncate(b.verification_note ?? "", 140)}`.trim();
    case "failed":
      return truncate(b.verification_note ?? "Marked failed.", 180);
  }
}

/** The Reconciliation Execution Card: the exact figures to enter in QBO's Reconcile screen, and the one rule. */
function ReconCard({
  entity,
  view,
  label,
  holds,
  batches,
  docById,
  stamp,
}: {
  entity: Entity;
  view: AccountView;
  label: string;
  holds: HoldItem[];
  batches: QboActionBatch[];
  docById: Map<string, DocumentRow>;
  stamp: (ts: string) => string;
}) {
  const { account, ap, statementLines } = view;

  if (!ap || ap.statement_end_date === null || ap.ending_balance_cents === null) {
    return (
      <div className="rounded-lg border border-dashed border-border p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="text-xs font-medium text-muted-foreground">Reconciliation Execution Card</div>
          <ReconStatusPill status="not_ready" />
        </div>
        <p className="mt-2 text-[13px] text-muted-foreground">
          No statement ending date or ending balance on file for this month. Upload the statement and run the tie-out first.
        </p>
      </div>
    );
  }

  const cleared = clearedBreakdown(statementLines);
  const input = { entity, account, accountPeriod: ap, expectedClearedCount: statementLines.length, cleared };
  const p = reconParams(input);
  const readiness = reconReadiness(ap, holds, batches);
  const active = ap.recon_status === "ready" || ap.recon_status === "in_progress";
  const doc = ap.recon_document_id ? (docById.get(ap.recon_document_id) ?? null) : null;

  return (
    <div className="@container rounded-lg border border-border" data-recon-card={ap.id}>
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="text-xs font-medium text-muted-foreground">Reconciliation Execution Card</div>
        <ReconStatusPill status={ap.recon_status} />
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 px-3 pt-3 text-[13px] @md:grid-cols-4">
        <div>
          <dt className="text-xs text-muted-foreground">Statement Ending Date</dt>
          <dd className="num mt-0.5 font-medium">{p.statementEndingDate}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Ending Balance</dt>
          <dd className="num mt-0.5 font-medium">{p.endingBalance}</dd>
          {p.isLiability ? <dd className="text-xs text-muted-foreground">Entered as a positive amount owed</dd> : null}
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Beginning Balance</dt>
          <dd className="num mt-0.5 font-medium">{p.beginningBalance ?? "Not on file"}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Expected cleared count</dt>
          <dd className="mt-0.5 font-medium">
            <span className="num">{p.expectedClearedCount}</span> {p.expectedClearedCount === 1 ? "item" : "items"}
          </dd>
          <dd className="text-xs text-muted-foreground">One per statement line</dd>
        </div>
      </dl>
      <p className="px-3 pt-2 pb-3 text-xs text-muted-foreground">
        {p.outLabel}: <span className="num text-foreground">{cleared.outCount}</span>, totaling{" "}
        <span className="num text-foreground">{formatUsd(cleared.outSumCents)}</span>. {p.inLabel}:{" "}
        <span className="num text-foreground">{cleared.inCount}</span>, totaling{" "}
        <span className="num text-foreground">{formatUsd(cleared.inSumCents)}</span>.
      </p>
      {ap.recon_status !== "verified" ? (
        <p className="mx-3 mb-3 rounded-md bg-muted/50 px-2.5 py-2 text-xs">
          <span className="font-semibold">Strict rule:</span> finish only when the Difference is exactly <span className="num">$0.00</span>{" "}
          with zero adjustments. If it is not, do not click Finish. Stop and report the Difference.
        </p>
      ) : null}

      <div className="border-t border-border px-3 py-3">
        {ap.recon_status === "verified" ? (
          <Callout tone="ok" icon={<ShieldCheck />} title="Verified in QBO at $0.00 difference">
            {ap.recon_verified_by ? `By ${ap.recon_verified_by}` : "Verified"}
            {ap.recon_verified_at ? ` on ${stamp(ap.recon_verified_at)}` : ""}.{ap.recon_note ? ` ${ap.recon_note}` : ""}
            {doc ? <span className="mt-1 block text-xs">Screenshot on file: <a href={`/api/documents/${doc.id}`} className="underline underline-offset-2">{doc.file_name}</a></span> : null}
          </Callout>
        ) : (
          <>
            <ReconControls
              accountPeriodId={ap.id}
              label={label}
              status={ap.recon_status}
              ready={readiness.ready}
              reasons={readiness.reasons}
              prompt={active && readiness.ready ? buildReconPrompt(input) : null}
              note={ap.recon_note}
              noteIsDifference={isReconDifferenceNote(ap.recon_note)}
            />
            {doc ? <p className="mt-2 text-xs text-muted-foreground">Screenshot on file: <a href={`/api/documents/${doc.id}`} className="underline underline-offset-2">{doc.file_name}</a></p> : null}
          </>
        )}
      </div>
    </div>
  );
}
