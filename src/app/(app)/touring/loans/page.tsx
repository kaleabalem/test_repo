import { Landmark } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";

import { Mask, Money } from "@/components/app/money";
import { EmptyState, PageHeader, Section, StatCard } from "@/components/app/page-header";
import { Callout, Pill } from "@/components/app/pill";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { db } from "@/lib/db";
import type { LoanPayment, LoanSchedule, ProposedAdjustment } from "@/lib/db/types";
import { amortize } from "@/lib/engine/music";
import { formatDate, formatUsd, periodLabel, periodOf, plural, todayISO } from "@/lib/format";
import { loanCorrections } from "@/lib/services/touring";
import { cn } from "@/lib/utils";

import { ADJUSTMENT_STATUS, LOAN_PAYMENT_STATUS } from "../_components/labels";
import { ModulesOff } from "../_components/modules-off";
import { loadTouringScope } from "../_lib/scope";
import { AddLoanButton, ProposeCorrectionButton, ValidateButton, type LoanEntityOption } from "./loan-controls";

export const metadata: Metadata = { title: "Loans and Splits" };

type PaymentRow = Pick<
  LoanPayment,
  | "seq"
  | "due_date"
  | "payment_cents"
  | "principal_cents"
  | "interest_cents"
  | "balance_after_cents"
  | "qbo_row_ref"
  | "qbo_principal_cents"
  | "qbo_interest_cents"
  | "status"
>;

const rate = (bps: number) => `${(bps / 100).toFixed(2)}%`;
const live = (a: ProposedAdjustment) => a.status !== "rejected";

export default async function LoansPage({ searchParams }: { searchParams: Promise<{ loan?: string | string[] }> }) {
  const t = await loadTouringScope();
  if (!t.enabled) return <ModulesOff title="Loans and Splits" clientName={t.ws.client?.name ?? null} />;

  const sp = await searchParams;
  const wanted = typeof sp.loan === "string" ? sp.loan : null;
  const store = await db();
  const period = t.ws.scope.period;
  const month = periodLabel(period);
  const registry = t.ws.registry;
  const today = todayISO(t.ws.settings.timezone);

  const [loans, coa] =
    t.entityIds.length > 0
      ? await Promise.all([
          store.list("loan_schedules", { where: { entity_id: t.entityIds }, orderBy: "created_at" }),
          store.list("coa_accounts", { where: { entity_id: t.entityIds } }),
        ])
      : [[], []];
  const stored = loans.length > 0 ? await store.list("loan_payments", { where: { loan_id: loans.map((l) => l.id) }, orderBy: "seq" }) : [];

  /** The stored schedule, or the one computed from the loan terms when nothing is stored yet. */
  const scheduleOf = (loan: LoanSchedule): { rows: PaymentRow[]; computed: boolean } => {
    const rows = stored.filter((p) => p.loan_id === loan.id);
    if (rows.length > 0) return { rows, computed: false };
    return {
      rows: amortize(loan).map((r) => ({ ...r, qbo_row_ref: null, qbo_principal_cents: null, qbo_interest_cents: null, status: "scheduled" as const })),
      computed: true,
    };
  };
  const inScope = (rows: PaymentRow[]) => rows.find((p) => periodOf(p.due_date) === period) ?? null;

  const entityOptions: LoanEntityOption[] = t.entities.map((e) => {
    const accounts = coa.filter((c) => c.entity_id === e.id && c.is_active);
    return {
      id: e.id,
      label: t.entityTitle(e),
      accounts: t.accounts.filter((a) => a.entity_id === e.id).map((a) => ({ id: a.id, label: `${a.name} ...${a.account_mask}` })),
      liabilityAccounts: accounts.filter((c) => /liabilit/i.test(c.account_type)).map((c) => c.name).sort((a, b) => a.localeCompare(b)),
      expenseAccounts: accounts.filter((c) => /expense/i.test(c.account_type)).map((c) => c.name).sort((a, b) => a.localeCompare(b)),
    };
  });

  const selected = loans.find((l) => l.id === wanted) ?? loans[0] ?? null;
  const withLoans = t.entities.filter((e) => loans.some((l) => l.entity_id === e.id));
  const without = t.entities.filter((e) => !withLoans.includes(e));

  // Detail of the selected loan: its schedule, the month's payment, the QBO row and any correction already proposed.
  const detail = selected ? scheduleOf(selected) : null;
  const due = detail ? inScope(detail.rows) : null;
  const selectedEntity = selected ? registry.entityById.get(selected.entity_id) : undefined;
  const paymentAccount = selected?.payment_account_id ? registry.accountById.get(selected.payment_account_id) : undefined;
  const [qboRows, loanAdjustments] =
    selected && due?.qbo_row_ref
      ? await Promise.all([
          store.list("qbo_transactions", { where: { entity_id: selected.entity_id, row_ref: due.qbo_row_ref } }),
          store.list("proposed_adjustments", { where: { entity_id: selected.entity_id, qbo_row_ref: due.qbo_row_ref, source: "loan" } }),
        ])
      : [[], []];
  const qboRow = qboRows.find((x) => !x.is_voided) ?? null;
  const liveProposals = loanAdjustments.filter(live);
  const rejectedProposals = loanAdjustments.filter((a) => !live(a));
  const corrections =
    selected && due && due.status === "split_mismatch" && qboRow
      ? loanCorrections(due, selected, qboRow, { qbo_principal_cents: due.qbo_principal_cents, qbo_interest_cents: due.qbo_interest_cents })
      : [];
  const paidThrough = detail ? detail.rows.filter((p) => p.due_date <= today).length : 0;

  return (
    <>
      <PageHeader
        title="Loans and Splits"
        description="Each loan payment is part principal and part interest. The amortization schedule says how much of each, and the QBO entry is checked against it."
        actions={<AddLoanButton entities={entityOptions} today={today} />}
      />

      {loans.length === 0 || !selected || !detail ? (
        <Section>
          <EmptyState
            icon={<Landmark />}
            title="No loans on file"
            description="Add a loan to compute its level payment and amortization schedule, then validate each month's payment against QBO."
          />
        </Section>
      ) : (
        <div className="grid gap-6">
          {withLoans.map((entity) => (
            <Section key={entity.id} title={`Loans: ${t.entityTitle(entity)}`} bodyClassName="overflow-x-auto">
              <Table className="text-[13px] [&_td]:align-top">
                <TableHeader>
                  <TableRow className="text-xs hover:bg-transparent">
                    <TableHead className="pl-4">Loan and lender</TableHead>
                    <TableHead className="text-right">Original principal</TableHead>
                    <TableHead className="text-right">Rate</TableHead>
                    <TableHead className="text-right">Term</TableHead>
                    <TableHead className="text-right">Payment</TableHead>
                    <TableHead>Liability account</TableHead>
                    <TableHead>Interest account</TableHead>
                    <TableHead>{month} payment</TableHead>
                    <TableHead className="pr-4" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {loans
                    .filter((l) => l.entity_id === entity.id)
                    .map((loan) => {
                      const payment = inScope(scheduleOf(loan).rows);
                      const isSelected = loan.id === selected.id;
                      return (
                        <TableRow key={loan.id} data-loan={loan.id} className={cn(isSelected && "bg-muted/50 hover:bg-muted/50")}>
                          <TableCell className="max-w-72 pl-4 whitespace-normal">
                            <div className="font-medium">{loan.name}</div>
                            <div className="text-xs text-muted-foreground">{loan.lender}</div>
                          </TableCell>
                          <TableCell className="text-right">
                            <Money cents={loan.original_principal_cents} />
                          </TableCell>
                          <TableCell className="num text-right">{rate(loan.annual_rate_bps)}</TableCell>
                          <TableCell className="num text-right">{loan.term_months} mo</TableCell>
                          <TableCell className="text-right">
                            <Money cents={loan.payment_cents} />
                          </TableCell>
                          <TableCell className="whitespace-normal">{loan.liability_account}</TableCell>
                          <TableCell className="whitespace-normal">{loan.interest_account}</TableCell>
                          <TableCell>
                            {payment ? (
                              <Pill tone={LOAN_PAYMENT_STATUS[payment.status].tone}>{LOAN_PAYMENT_STATUS[payment.status].label}</Pill>
                            ) : (
                              <span className="text-xs text-muted-foreground">None due</span>
                            )}
                          </TableCell>
                          <TableCell className="pr-4 text-right">
                            {isSelected ? (
                              <span className="text-xs text-muted-foreground">Shown below</span>
                            ) : (
                              <Link href={`/touring/loans?loan=${loan.id}`} className="text-xs font-medium underline underline-offset-2">
                                View schedule
                              </Link>
                            )}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                </TableBody>
              </Table>
            </Section>
          ))}
          {without.length > 0 ? (
            <p className="-mt-3 text-xs text-muted-foreground">No loans on file for {without.map((e) => t.entityTitle(e)).join(", ")}.</p>
          ) : null}

          <div className="grid gap-3" data-selected-loan={selected.id}>
            <div>
              <h2 className="text-base font-semibold">{selected.name}</h2>
              <p className="text-sm text-muted-foreground">
                {selectedEntity?.name ?? "Unknown entity"}, {selected.lender}. {formatUsd(selected.original_principal_cents)} at{" "}
                {rate(selected.annual_rate_bps)} over {selected.term_months} months, first payment {formatDate(selected.first_payment_date, { year: true })}.
                {paymentAccount ? (
                  <>
                    {" "}
                    Paid from {paymentAccount.name} <Mask last4={paymentAccount.account_mask} />.
                  </>
                ) : null}
              </p>
              {selected.notes ? <p className="mt-1 text-xs text-muted-foreground">{selected.notes}</p> : null}
            </div>

            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <StatCard label="Level payment" value={<Money cents={selected.payment_cents} symbol />} hint={`${paidThrough} of ${plural(detail.rows.length, "payment")} due to date`} />
              <StatCard
                label={`Principal in ${month}`}
                value={<Money cents={due?.principal_cents ?? null} symbol />}
                hint={due ? `Payment ${due.seq}, to ${selected.liability_account}` : `No payment due in ${month}`}
              />
              <StatCard
                label={`Interest in ${month}`}
                value={<Money cents={due?.interest_cents ?? null} symbol />}
                hint={due ? `Payment ${due.seq}, to ${selected.interest_account}` : `No payment due in ${month}`}
              />
              <StatCard
                label={`Scheduled balance after ${month}`}
                value={<Money cents={due?.balance_after_cents ?? null} symbol />}
                hint="From the amortization schedule"
              />
            </div>

            <Section
              title={`${month} payment against QBO`}
              description={`The QBO row is found by the bank text "${selected.match_pattern}", the payment amount and a date within 7 days of the due date.`}
              actions={due ? <ValidateButton loanId={selected.id} month={month} /> : null}
              bodyClassName="p-4"
            >
              {!due ? (
                <p className="text-sm text-muted-foreground">This loan has no payment due in {month}. Move the month to one inside the loan term.</p>
              ) : (
                <div className="grid gap-4" data-testid="loan-month" data-status={due.status}>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs sm:text-[13px] [&_td:not(:first-child)]:pl-2 sm:[&_td:not(:first-child)]:pl-3 [&_th:not(:first-child)]:pl-2 sm:[&_th:not(:first-child)]:pl-3">
                      <thead>
                        <tr className="text-left text-xs text-muted-foreground">
                          <th className="pb-2 font-medium">Payment {due.seq}, due {formatDate(due.due_date, { year: true })}</th>
                          <th className="pb-2 text-right font-medium">Principal</th>
                          <th className="pb-2 text-right font-medium">Interest</th>
                          <th className="pb-2 text-right font-medium">Payment</th>
                        </tr>
                      </thead>
                      <tbody className="[&_td]:border-t [&_td]:border-border [&_td]:py-2">
                        <tr>
                          <td>
                            <div className="font-medium">Amortization schedule</div>
                            <div className="text-xs text-muted-foreground">Computed from the loan terms above</div>
                          </td>
                          <td className="text-right">
                            <Money cents={due.principal_cents} />
                          </td>
                          <td className="text-right">
                            <Money cents={due.interest_cents} />
                          </td>
                          <td className="text-right">
                            <Money cents={due.payment_cents} />
                          </td>
                        </tr>
                        <tr>
                          <td>
                            <div className="font-medium">
                              Booked in QBO{due.qbo_row_ref ? <span className="num ml-1.5">row {due.qbo_row_ref}</span> : null}
                            </div>
                            <div className="text-xs text-muted-foreground">
                              {due.qbo_row_ref
                                ? qboRow
                                  ? `${formatDate(qboRow.txn_date, { year: true })}, ${
                                      qboRow.splits && qboRow.splits.length > 0
                                        ? `split: ${qboRow.splits.map((s) => `${formatUsd(Math.abs(s.amount_cents))} to ${s.category}`).join(", ")}`
                                        : `booked entirely to ${qboRow.category ?? "no category"}`
                                    }`
                                  : "That row is not in the QBO export on file"
                                : due.status === "missing"
                                  ? "No matching payment found in QBO"
                                  : "Not checked against QBO yet"}
                            </div>
                          </td>
                          <td className="text-right">
                            <Money cents={due.qbo_principal_cents} />
                          </td>
                          <td className="text-right">
                            <Money cents={due.qbo_interest_cents} />
                          </td>
                          <td className="text-right">
                            <Money cents={due.qbo_row_ref && qboRow ? Math.abs(qboRow.amount_cents) : null} />
                          </td>
                        </tr>
                        {due.qbo_principal_cents !== null && due.qbo_interest_cents !== null ? (
                          <tr className="font-medium">
                            <td>Difference, QBO less schedule</td>
                            <td className="text-right">
                              <Money cents={due.qbo_principal_cents - due.principal_cents} variance />
                            </td>
                            <td className="text-right">
                              <Money cents={due.qbo_interest_cents - due.interest_cents} variance />
                            </td>
                            <td className="text-right">
                              <Money cents={qboRow ? Math.abs(qboRow.amount_cents) - due.payment_cents : null} variance />
                            </td>
                          </tr>
                        ) : null}
                      </tbody>
                    </table>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <Pill tone={LOAN_PAYMENT_STATUS[due.status].tone}>{LOAN_PAYMENT_STATUS[due.status].label}</Pill>
                    <span className="text-muted-foreground">
                      {due.status === "matched"
                        ? "The QBO split agrees with the schedule."
                        : due.status === "split_mismatch"
                          ? "The QBO split does not agree with the schedule. The difference stays here until QBO is corrected."
                          : due.status === "missing"
                            ? "The payment is past due and no QBO row matches it."
                            : due.due_date > today
                              ? "Not due yet."
                              : "Not validated yet. Validate to check the QBO row."}
                    </span>
                  </div>

                  {due.status === "split_mismatch" ? (
                    liveProposals.length > 0 ? (
                      <Callout tone="warn" title="A correction is already in Proposed Adjustments">
                        <ul className="grid gap-1">
                          {liveProposals.map((a) => (
                            <li key={a.id} className="flex flex-wrap items-center gap-2">
                              <Pill tone={ADJUSTMENT_STATUS[a.status].tone}>{ADJUSTMENT_STATUS[a.status].label}</Pill>
                              <span>
                                <span className="num">{formatUsd(a.amount_cents)}</span> from {a.from_account} to {a.to_account}, QBO row{" "}
                                <span className="num">{a.qbo_row_ref}</span>
                              </span>
                            </li>
                          ))}
                        </ul>
                        <p className="mt-1.5 text-xs">
                          <Link href="/adjustments" className="font-medium underline underline-offset-2">
                            Review in Proposed Adjustments
                          </Link>
                          . Nothing is posted to QBO from here. After the entry is fixed in QBO and a new export is uploaded, validate again.
                        </p>
                      </Callout>
                    ) : (
                      <Callout tone="bad" title="Correction to propose">
                        {corrections.length > 0 ? (
                          <ul className="grid gap-0.5">
                            {corrections.map((c) => (
                              <li key={`${c.from_account}|${c.to_account}`}>
                                Move <span className="num">{formatUsd(c.amount_cents)}</span> from {c.from_account} to {c.to_account} (QBO row{" "}
                                <span className="num">{due.qbo_row_ref}</span>).
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p>
                            This row is split in a way one reclass cannot fix. Re-enter the split in QBO: {formatUsd(due.principal_cents)} to{" "}
                            {selected.liability_account} and {formatUsd(due.interest_cents)} to {selected.interest_account}.
                          </p>
                        )}
                        {rejectedProposals.length > 0 ? (
                          <p className="mt-1 text-xs">An earlier correction for this row was rejected{rejectedProposals[0].decided_by ? ` by ${rejectedProposals[0].decided_by}` : ""}.</p>
                        ) : null}
                        {corrections.length > 0 ? (
                          <div className="mt-2 flex flex-wrap items-center gap-2">
                            <ProposeCorrectionButton loanId={selected.id} />
                            <span className="text-xs">Adds it to Proposed Adjustments for your decision. Nothing is posted.</span>
                          </div>
                        ) : null}
                      </Callout>
                    )
                  ) : null}
                </div>
              )}
            </Section>

            <Section
              title="Amortization schedule"
              description={
                detail.computed
                  ? "Computed from the loan terms. Nothing is stored yet: validating a month stores the schedule."
                  : `${plural(detail.rows.length, "payment")}. QBO columns show what was booked for each payment that has been validated.`
              }
              bodyClassName="overflow-x-auto"
            >
              <Table className="text-[13px]">
                <TableHeader>
                  <TableRow className="text-xs hover:bg-transparent">
                    <TableHead className="pl-4 text-right">No.</TableHead>
                    <TableHead>Due date</TableHead>
                    <TableHead className="text-right">Payment</TableHead>
                    <TableHead className="text-right">Principal</TableHead>
                    <TableHead className="text-right">Interest</TableHead>
                    <TableHead className="text-right">Balance after</TableHead>
                    <TableHead>QBO row</TableHead>
                    <TableHead className="text-right">QBO principal</TableHead>
                    <TableHead className="text-right">QBO interest</TableHead>
                    <TableHead className="pr-4">Status</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {detail.rows.map((p) => {
                    const scoped = periodOf(p.due_date) === period;
                    const status = LOAN_PAYMENT_STATUS[p.status];
                    const off = (qbo: number | null, scheduled: number) => qbo !== null && qbo !== scheduled;
                    return (
                      <TableRow key={p.seq} data-seq={p.seq} data-in-scope={scoped || undefined} className={cn(scoped && "bg-muted/60 font-medium hover:bg-muted/60")}>
                        <TableCell className="num pl-4 text-right text-muted-foreground">{p.seq}</TableCell>
                        <TableCell className="num">
                          {formatDate(p.due_date, { year: true })}
                          {scoped ? <span className="ml-2 font-sans text-[11px] font-medium text-muted-foreground">month in scope</span> : null}
                        </TableCell>
                        <TableCell className="text-right">
                          <Money cents={p.payment_cents} />
                        </TableCell>
                        <TableCell className="text-right">
                          <Money cents={p.principal_cents} />
                        </TableCell>
                        <TableCell className="text-right">
                          <Money cents={p.interest_cents} />
                        </TableCell>
                        <TableCell className="text-right">
                          <Money cents={p.balance_after_cents} />
                        </TableCell>
                        <TableCell className="num">{p.qbo_row_ref ?? ""}</TableCell>
                        <TableCell className="text-right">
                          <Money cents={p.qbo_principal_cents} className={off(p.qbo_principal_cents, p.principal_cents) ? "text-bad" : undefined} />
                        </TableCell>
                        <TableCell className="text-right">
                          <Money cents={p.qbo_interest_cents} className={off(p.qbo_interest_cents, p.interest_cents) ? "text-bad" : undefined} />
                        </TableCell>
                        <TableCell className="pr-4">
                          <Pill tone={status.tone}>{status.label}</Pill>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </Section>
          </div>
        </div>
      )}
    </>
  );
}
