import { CircleCheck, Scale } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";

import { Mask, Money } from "@/components/app/money";
import { EmptyState, PageHeader, Section, StatCard } from "@/components/app/page-header";
import { Callout, Pill, type Tone } from "@/components/app/pill";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { db } from "@/lib/db";
import type { HoldStatus, ProposedAdjustment } from "@/lib/db/types";
import { detectLabelAdvances } from "@/lib/engine/music";
import { parseMemo } from "@/lib/engine/rules";
import { comparePeriods, formatDate, formatUsd, periodLabel, plural, sumCents } from "@/lib/format";
import { advanceLiabilityOptions } from "@/lib/services/touring";

import { ADJUSTMENT_STATUS } from "../_components/labels";
import { ModulesOff } from "../_components/modules-off";
import { loadTouringScope } from "../_lib/scope";
import { ProposeReclass } from "./propose-reclass";

export const metadata: Metadata = { title: "Label Advances" };

const HOLD_STATUS: Record<HoldStatus, { label: string; tone: Tone }> = {
  open: { label: "Held", tone: "warn" },
  approved: { label: "Approved", tone: "ok" },
  client_question: { label: "Client question", tone: "warn" },
  internal_question: { label: "Internal question", tone: "warn" },
  batched: { label: "In a batch", tone: "ai" },
  posted: { label: "Posted", tone: "ok" },
  dismissed: { label: "Dismissed", tone: "idle" },
};

const live = (a: ProposedAdjustment) => a.status !== "rejected";
const waiting = (a: ProposedAdjustment) => a.status === "proposed" || a.status === "approved";

function SubHeading({ children, note }: { children: React.ReactNode; note?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-t border-border px-4 pt-3 pb-2 first:border-t-0">
      <h3 className="text-[13px] font-semibold">{children}</h3>
      {note ? <p className="text-xs text-muted-foreground">{note}</p> : null}
    </div>
  );
}

export default async function AdvancesPage() {
  const t = await loadTouringScope();
  if (!t.enabled) return <ModulesOff title="Label Advances" clientName={t.ws.client?.name ?? null} />;

  const store = await db();
  const period = t.ws.scope.period;
  const registry = t.ws.registry;
  const [txns, coa, alerts, holdsInMonth, adjustments] =
    t.entityIds.length > 0
      ? await Promise.all([
          store.list("qbo_transactions", { where: { entity_id: t.entityIds, period }, orderBy: "txn_date" }),
          store.list("coa_accounts", { where: { entity_id: t.entityIds } }),
          store.list("hygiene_alerts", { where: { entity_id: t.entityIds, kind: "label_advance_as_income", status: "open" } }),
          store.list("hold_items", { where: { entity_id: t.entityIds, period }, orderBy: "txn_date" }),
          store.list("proposed_adjustments", { where: { entity_id: t.entityIds } }),
        ])
      : [[], [], [], [], []];
  // Array columns cannot be filtered in the store: filter the flag in code.
  const holds = holdsInMonth.filter((h) => h.guardrail_flags.includes("label_advance"));
  const openAlerts = alerts.filter((a) => a.period === null || comparePeriods(a.period, period) <= 0);

  const lineIds = [...new Set(holds.map((h) => h.statement_line_id).filter((id): id is string => Boolean(id)))];
  const citedTxnIds = [...new Set(openAlerts.flatMap((a) => a.qbo_transaction_ids))];
  const [holdLines, citedTxns] = await Promise.all([
    lineIds.length > 0 ? store.list("statement_lines", { where: { id: lineIds } }) : [],
    citedTxnIds.length > 0 ? store.list("qbo_transactions", { where: { id: citedTxnIds } }) : [],
  ]);
  const lineById = new Map(holdLines.map((l) => [l.id, l]));
  const txnById = new Map(citedTxns.map((x) => [x.id, x]));

  const blocks = t.entities.map((entity) => {
    const entityCoa = coa.filter((c) => c.entity_id === entity.id);
    const findings = detectLabelAdvances(
      txns.filter((x) => x.entity_id === entity.id),
      entityCoa,
    );
    const entityAdjustments = adjustments.filter((a) => a.entity_id === entity.id);
    const entityAlerts = openAlerts.filter((a) => a.entity_id === entity.id);
    const entityHolds = holds.filter((h) => h.entity_id === entity.id);
    // Rows this page is about: the month's findings plus the rows cited by open alerts.
    const rowRefs = new Set([
      ...findings.map((f) => f.txn.row_ref),
      ...entityAlerts.flatMap((a) => a.qbo_transaction_ids.map((id) => txnById.get(id)?.row_ref).filter((r): r is string => Boolean(r))),
    ]);
    const related = entityAdjustments
      .filter(
        (a) =>
          (a.qbo_row_ref !== null && rowRefs.has(a.qbo_row_ref)) ||
          (a.source === "guardrail" && a.period === period && /advance|recoup/i.test(`${a.to_account} ${a.description}`)),
      )
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
    const rows = findings.map((f) => {
      const proposals = entityAdjustments.filter((a) => a.qbo_row_ref === f.txn.row_ref);
      const options = advanceLiabilityOptions(entityCoa, f.liability_account);
      const account = registry.accountById.get(f.txn.account_id);
      return {
        finding: f,
        account,
        payee: f.txn.payee || parseMemo(f.txn.memo)?.payee || null,
        liveProposal: proposals.find(live) ?? null,
        rejected: proposals.filter((a) => !live(a)),
        options,
        missingFromCoa: entityCoa.some((c) => c.is_active && c.name === f.liability_account) ? null : f.liability_account,
      };
    });
    return { entity, rows, alerts: entityAlerts, holds: entityHolds, related };
  });

  const shown = blocks.filter((b) => b.rows.length + b.alerts.length + b.holds.length + b.related.length > 0);
  const clean = blocks.filter((b) => !shown.includes(b));

  return (
    <>
      <PageHeader
        title="Label Advances"
        description={`Label advance and recoupment guardrail for ${periodLabel(period, { long: true })}.`}
      />

      <Callout tone="warn" icon={<Scale />} className="mb-6">
        Label advances and recoupable tour support belong in a balance sheet liability until they are recouped, not in operating income. A reclass
        proposed here goes to Proposed Adjustments for your decision. Nothing is posted to QBO from this page.
      </Callout>

      {shown.length === 0 ? (
        <Section>
          <EmptyState
            icon={<CircleCheck />}
            title={`No label advances flagged in ${periodLabel(period)}`}
            description="No QBO row in this month reads as an advance booked to income, no alert is open and no held line carries the label advance flag."
          />
        </Section>
      ) : (
        <div className="grid gap-8">
          {shown.map(({ entity, rows, alerts: entityAlerts, holds: entityHolds, related }) => {
            const booked = sumCents(rows.map((r) => r.finding.txn.amount_cents));
            const uncovered = rows.filter((r) => !r.liveProposal);
            const pending = related.filter(waiting);
            return (
              <div key={entity.id} className="grid gap-3" data-entity={entity.short_name}>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <StatCard
                    label="Advances booked to income"
                    value={<Money cents={booked} symbol />}
                    hint={
                      rows.length === 0
                        ? `No QBO row flagged in ${periodLabel(period)}`
                        : `${plural(rows.length, "QBO row")} in ${periodLabel(period)}, ${uncovered.length} without a proposed reclass`
                    }
                    tone={rows.length === 0 ? "ok" : "bad"}
                  />
                  <StatCard
                    label="Reclass waiting for your decision"
                    value={<Money cents={sumCents(pending.map((a) => a.amount_cents))} symbol />}
                    hint={`${plural(pending.length, "proposed adjustment")} not yet posted in QBO`}
                    tone={pending.length > 0 ? "warn" : undefined}
                    href="/adjustments"
                  />
                  <StatCard
                    label="Held before booking"
                    value={<Money cents={sumCents(entityHolds.map((h) => h.amount_cents))} symbol />}
                    hint={`${plural(entityHolds.length, "held line")} flagged as a label advance`}
                    tone={entityHolds.some((h) => !["posted", "dismissed"].includes(h.status)) ? "warn" : undefined}
                    href="/holds"
                  />
                </div>

                <Section title={t.entityTitle(entity)} bodyClassName="p-0">
                  <SubHeading note={`From the QBO Transaction Detail for ${periodLabel(period)}`}>Booked to an income account in QBO</SubHeading>
                  {rows.length === 0 ? (
                    <p className="px-4 pb-4 text-sm text-muted-foreground">No QBO row in this month reads as a label advance booked to income.</p>
                  ) : (
                    <div className="overflow-x-auto">
                      <Table className="text-[13px] [&_td]:align-top">
                        <TableHeader>
                          <TableRow className="text-xs hover:bg-transparent">
                            <TableHead className="pl-4">Date</TableHead>
                            <TableHead>QBO row</TableHead>
                            <TableHead>Payee and memo</TableHead>
                            <TableHead>Booked to</TableHead>
                            <TableHead className="text-right">Amount</TableHead>
                            <TableHead className="pr-4">Reclass to liability</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {rows.map(({ finding, account, payee, liveProposal, rejected, options, missingFromCoa }) => (
                            <TableRow key={finding.txn.id} data-qbo-row={finding.txn.row_ref} className="align-top">
                              <TableCell className="num pl-4">{formatDate(finding.txn.txn_date, { year: true })}</TableCell>
                              <TableCell>
                                <span className="num font-medium">{finding.txn.row_ref}</span>
                                {account ? (
                                  <div className="text-xs text-muted-foreground">
                                    {account.name} <Mask last4={account.account_mask} />
                                  </div>
                                ) : null}
                              </TableCell>
                              <TableCell className="max-w-80 whitespace-normal">
                                <div className="font-medium">{payee ?? "No payee in QBO"}</div>
                                {finding.txn.memo ? <div className="text-xs leading-snug break-words text-muted-foreground">{finding.txn.memo}</div> : null}
                              </TableCell>
                              <TableCell className="whitespace-normal">
                                <Pill tone="bad">{finding.txn.category}</Pill>
                                <div className="mt-1 text-xs text-muted-foreground">Income account</div>
                              </TableCell>
                              <TableCell className="text-right font-medium">
                                <Money cents={finding.txn.amount_cents} />
                              </TableCell>
                              <TableCell className="pr-4 whitespace-normal">
                                {liveProposal ? (
                                  <div className="grid gap-1">
                                    <div>
                                      <Pill tone={ADJUSTMENT_STATUS[liveProposal.status].tone}>{ADJUSTMENT_STATUS[liveProposal.status].label}</Pill>
                                    </div>
                                    <div className="text-xs text-muted-foreground">
                                      {formatUsd(liveProposal.amount_cents)} from {liveProposal.from_account} to {liveProposal.to_account}
                                    </div>
                                    <Link href="/adjustments" className="text-xs font-medium underline underline-offset-2">
                                      Review in Proposed Adjustments
                                    </Link>
                                  </div>
                                ) : (
                                  <div className="grid gap-1.5">
                                    <ProposeReclass txnId={finding.txn.id} rowRef={finding.txn.row_ref} options={options} missingFromCoa={missingFromCoa} />
                                    {rejected.length > 0 ? (
                                      <p className="text-[11px] text-muted-foreground">
                                        An earlier proposal for this row was rejected{rejected[0].decided_by ? ` by ${rejected[0].decided_by}` : ""}.
                                      </p>
                                    ) : null}
                                  </div>
                                )}
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  )}

                  {entityAlerts.length > 0 ? (
                    <>
                      <SubHeading note="Open hygiene alerts of this kind">Open alerts</SubHeading>
                      <ul className="grid gap-2 px-4 pb-4">
                        {entityAlerts.map((a) => {
                          const refs = a.qbo_transaction_ids.map((id) => txnById.get(id)?.row_ref).filter(Boolean);
                          return (
                            <li key={a.id}>
                              <Callout tone={a.severity === "info" ? "idle" : a.severity === "warn" ? "warn" : "bad"} title={a.title}>
                                <p>{a.detail}</p>
                                <p className="mt-1 text-xs text-muted-foreground">
                                  {a.period ? `${periodLabel(a.period)}. ` : ""}
                                  {refs.length > 0 ? `Cites QBO ${refs.length === 1 ? "row" : "rows"} ${refs.join(", ")}.` : "No QBO row cited."}
                                </p>
                              </Callout>
                            </li>
                          );
                        })}
                      </ul>
                    </>
                  ) : null}

                  {entityHolds.length > 0 ? (
                    <>
                      <SubHeading note="Held lines carrying the label advance flag, decided in the Hold Queue">Held lines</SubHeading>
                      <div className="overflow-x-auto">
                        <Table className="text-[13px] [&_td]:align-top">
                          <TableHeader>
                            <TableRow className="text-xs hover:bg-transparent">
                              <TableHead className="pl-4">Date</TableHead>
                              <TableHead>Statement line</TableHead>
                              <TableHead>Bank text</TableHead>
                              <TableHead className="text-right">Amount</TableHead>
                              <TableHead>Suggested category</TableHead>
                              <TableHead className="pr-4">Status</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {entityHolds.map((h) => {
                              const account = registry.accountById.get(h.account_id);
                              const line = h.statement_line_id ? lineById.get(h.statement_line_id) : undefined;
                              return (
                                <TableRow key={h.id} className="align-top">
                                  <TableCell className="num pl-4">{formatDate(h.txn_date, { year: true })}</TableCell>
                                  <TableCell>
                                    <span className="num font-medium">{line ? `Line ${line.line_no}` : "No statement line"}</span>
                                    {account ? (
                                      <div className="text-xs text-muted-foreground">
                                        {account.name} <Mask last4={account.account_mask} />
                                      </div>
                                    ) : null}
                                  </TableCell>
                                  <TableCell className="max-w-80 whitespace-normal">
                                    <div className="num text-xs break-words whitespace-normal">{h.bank_description}</div>
                                    {h.hold_reason ? <div className="mt-1 text-xs leading-snug text-muted-foreground">{h.hold_reason}</div> : null}
                                  </TableCell>
                                  <TableCell className="text-right font-medium">
                                    <Money cents={h.amount_cents} />
                                  </TableCell>
                                  <TableCell className="whitespace-normal">
                                    {h.decided_category ?? h.suggested_category ?? "Unclassified / Hold"}
                                    {h.citation ? <div className="text-xs text-muted-foreground">{h.citation}</div> : null}
                                  </TableCell>
                                  <TableCell className="pr-4">
                                    <Pill tone={HOLD_STATUS[h.status].tone}>{HOLD_STATUS[h.status].label}</Pill>
                                    <div className="mt-1">
                                      <Link href="/holds" className="text-xs font-medium underline underline-offset-2">
                                        Open Hold Queue
                                      </Link>
                                    </div>
                                  </TableCell>
                                </TableRow>
                              );
                            })}
                          </TableBody>
                        </Table>
                      </div>
                    </>
                  ) : null}

                  {related.length > 0 ? (
                    <>
                      <SubHeading note="Decided in Proposed Adjustments. The app never posts to QBO.">Proposed adjustments</SubHeading>
                      <div className="overflow-x-auto">
                        <Table className="text-[13px] [&_td]:align-top">
                          <TableHeader>
                            <TableRow className="text-xs hover:bg-transparent">
                              <TableHead className="pl-4">QBO row</TableHead>
                              <TableHead>Adjustment</TableHead>
                              <TableHead>From</TableHead>
                              <TableHead>To</TableHead>
                              <TableHead className="text-right">Amount</TableHead>
                              <TableHead className="pr-4">Status</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {related.map((a) => (
                              <TableRow key={a.id} className="align-top">
                                <TableCell className="pl-4">
                                  <span className="num font-medium">{a.qbo_row_ref ?? "No row"}</span>
                                  {a.txn_date ? <div className="num text-xs text-muted-foreground">{formatDate(a.txn_date, { year: true })}</div> : null}
                                </TableCell>
                                <TableCell className="max-w-96 whitespace-normal">
                                  <div className="font-medium">{a.description}</div>
                                  <div className="text-xs leading-snug text-muted-foreground">{a.reason}</div>
                                </TableCell>
                                <TableCell className="whitespace-normal">{a.from_account}</TableCell>
                                <TableCell className="whitespace-normal">{a.to_account}</TableCell>
                                <TableCell className="text-right font-medium">
                                  <Money cents={a.amount_cents} />
                                </TableCell>
                                <TableCell className="pr-4">
                                  <Pill tone={ADJUSTMENT_STATUS[a.status].tone}>{ADJUSTMENT_STATUS[a.status].label}</Pill>
                                  {a.decided_by ? <div className="mt-1 text-xs text-muted-foreground">by {a.decided_by}</div> : null}
                                </TableCell>
                              </TableRow>
                            ))}
                          </TableBody>
                        </Table>
                      </div>
                    </>
                  ) : null}
                </Section>
              </div>
            );
          })}
        </div>
      )}

      {clean.length > 0 && shown.length > 0 ? (
        <p className="mt-4 text-xs text-muted-foreground">
          Nothing flagged in {periodLabel(period)} for {clean.map((b) => t.entityTitle(b.entity)).join(", ")}.
        </p>
      ) : null}
    </>
  );
}
