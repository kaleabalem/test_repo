"use client";

import { Plus, ShieldCheck } from "lucide-react";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { amortize, levelPayment } from "@/lib/engine/music";
import { formatDate, formatUsd, sumCents } from "@/lib/format";
import type { LoanInput } from "@/lib/services/touring";

import { centsFromInput, Field, NativeSelect } from "../_components/form-bits";
import { createLoanAction, proposeLoanCorrectionAction, validateLoanAction } from "./actions";

export interface LoanEntityOption {
  id: string;
  label: string;
  accounts: { id: string; label: string }[];
  /** Liability and expense accounts from the entity's chart of accounts, as suggestions. */
  liabilityAccounts: string[];
  expenseAccounts: string[];
}

export function ValidateButton({ loanId, month }: { loanId: string; month: string }) {
  const { pending, run } = useAction();
  return (
    <Button disabled={pending} onClick={() => run(() => validateLoanAction(loanId))}>
      <ShieldCheck /> {pending ? "Checking QBO..." : `Validate ${month} against QBO`}
    </Button>
  );
}

export function ProposeCorrectionButton({ loanId }: { loanId: string }) {
  const { pending, run } = useAction();
  return (
    <Button size="sm" disabled={pending} onClick={() => run(() => proposeLoanCorrectionAction(loanId))}>
      {pending ? "Proposing..." : "Propose correction"}
    </Button>
  );
}

export function AddLoanButton({ entities, today }: { entities: LoanEntityOption[]; today: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outline" className="bg-card" onClick={() => setOpen(true)} disabled={entities.length === 0}>
        <Plus /> Add loan
      </Button>
      {open ? <AddLoanDialog entities={entities} today={today} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function AddLoanDialog({ entities, today, onClose }: { entities: LoanEntityOption[]; today: string; onClose: () => void }) {
  const { pending, run } = useAction();
  const router = useRouter();
  const [entityId, setEntityId] = useState(entities[0]?.id ?? "");
  const [name, setName] = useState("");
  const [lender, setLender] = useState("");
  const [principal, setPrincipal] = useState("");
  const [rate, setRate] = useState("");
  const [term, setTerm] = useState("");
  const [firstDate, setFirstDate] = useState(today);
  const [liability, setLiability] = useState("");
  const [interest, setInterest] = useState("");
  const [paymentAccount, setPaymentAccount] = useState("");
  const [pattern, setPattern] = useState("");
  const [notes, setNotes] = useState("");
  const entity = entities.find((e) => e.id === entityId);

  const principalCents = centsFromInput(principal);
  const ratePct = rate.trim() === "" ? null : Number(rate);
  const bps = ratePct !== null && Number.isFinite(ratePct) ? Math.round(ratePct * 100) : null;
  const months = /^\d+$/.test(term.trim()) ? Number(term) : null;

  // The level payment and the schedule, computed the same way the server stores them.
  const preview = useMemo(() => {
    if (!principalCents || principalCents <= 0 || bps === null || bps < 0 || bps > 10_000 || !months || months < 1 || months > 600 || !firstDate) {
      return null;
    }
    const payment = levelPayment(principalCents, bps, months);
    const rows = amortize({
      original_principal_cents: principalCents,
      annual_rate_bps: bps,
      term_months: months,
      first_payment_date: firstDate,
      payment_cents: payment,
    });
    if (rows.length === 0) return null;
    return { payment, first: rows[0], last: rows[rows.length - 1], count: rows.length, interest: sumCents(rows.map((r) => r.interest_cents)) };
  }, [principalCents, bps, months, firstDate]);

  const submit = () => {
    if (!name.trim() || !lender.trim()) return toast.error("Enter the loan name and the lender.");
    if (!principalCents || principalCents <= 0) return toast.error("Enter the original principal.");
    if (bps === null || bps < 0 || bps > 10_000) return toast.error("Enter the annual rate as a percent, for example 6.75.");
    if (!months || months < 1) return toast.error("Enter the term in months.");
    if (!liability.trim() || !interest.trim()) return toast.error("Enter the liability account and the interest account.");
    if (!pattern.trim()) return toast.error("Enter the bank text that identifies the payment.");
    const input: LoanInput = {
      entity_id: entityId,
      name,
      lender,
      original_principal_cents: principalCents,
      annual_rate_bps: bps,
      term_months: months,
      first_payment_date: firstDate,
      liability_account: liability,
      interest_account: interest,
      payment_account_id: paymentAccount || null,
      match_pattern: pattern,
      notes: notes || null,
    };
    run(() => createLoanAction(input), {
      onDone: (data) => {
        onClose();
        if (data?.loanId) router.push(`/touring/loans?loan=${data.loanId}`);
      },
    });
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Add a loan</DialogTitle>
          <DialogDescription>
            The level payment and the amortization schedule are computed from the terms. Each month the QBO entry is checked against that split.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Entity" htmlFor="ln-entity">
            <NativeSelect
              id="ln-entity"
              value={entityId}
              onChange={(e) => {
                setEntityId(e.target.value);
                setPaymentAccount("");
              }}
            >
              {entities.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.label}
                </option>
              ))}
            </NativeSelect>
          </Field>
          <Field label="Paid from" htmlFor="ln-account" hint="The bank account the payment leaves from.">
            <NativeSelect id="ln-account" value={paymentAccount} onChange={(e) => setPaymentAccount(e.target.value)}>
              <option value="">Any account of this entity</option>
              {(entity?.accounts ?? []).map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </NativeSelect>
          </Field>
          <Field label="Loan name" htmlFor="ln-name">
            <Input id="ln-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Tour bus loan" />
          </Field>
          <Field label="Lender" htmlFor="ln-lender">
            <Input id="ln-lender" value={lender} onChange={(e) => setLender(e.target.value)} />
          </Field>
          <Field label="Original principal" htmlFor="ln-principal">
            <Input id="ln-principal" inputMode="decimal" placeholder="0.00" className="num text-right" value={principal} onChange={(e) => setPrincipal(e.target.value)} />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Annual rate, percent" htmlFor="ln-rate">
              <Input id="ln-rate" inputMode="decimal" placeholder="6.75" className="num text-right" value={rate} onChange={(e) => setRate(e.target.value)} />
            </Field>
            <Field label="Term, months" htmlFor="ln-term">
              <Input id="ln-term" inputMode="numeric" placeholder="60" className="num text-right" value={term} onChange={(e) => setTerm(e.target.value)} />
            </Field>
          </div>
          <Field label="First payment date" htmlFor="ln-first">
            <Input id="ln-first" type="date" className="num" value={firstDate} onChange={(e) => setFirstDate(e.target.value)} />
          </Field>
          <Field label="Bank text that identifies the payment" htmlFor="ln-pattern" hint="Matched against the payee and memo of the QBO row.">
            <Input id="ln-pattern" value={pattern} onChange={(e) => setPattern(e.target.value)} placeholder="HARBOR EQUIPMENT FINANCE" />
          </Field>
          <Field label="Liability account (principal)" htmlFor="ln-liability">
            <Input id="ln-liability" list="ln-liabilities" value={liability} onChange={(e) => setLiability(e.target.value)} />
            <datalist id="ln-liabilities">
              {(entity?.liabilityAccounts ?? []).map((a) => (
                <option key={a} value={a} />
              ))}
            </datalist>
          </Field>
          <Field label="Interest account" htmlFor="ln-interest">
            <Input id="ln-interest" list="ln-expenses" value={interest} onChange={(e) => setInterest(e.target.value)} />
            <datalist id="ln-expenses">
              {(entity?.expenseAccounts ?? []).map((a) => (
                <option key={a} value={a} />
              ))}
            </datalist>
          </Field>
        </div>

        <div className="rounded-lg border border-border bg-muted/40 p-3 text-sm" data-testid="loan-preview">
          {preview ? (
            <dl className="grid grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-4">
              <div>
                <dt className="text-xs text-muted-foreground">Level payment</dt>
                <dd className="num font-semibold">{formatUsd(preview.payment)}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">First payment split</dt>
                <dd className="num">
                  {formatUsd(preview.first.principal_cents)} principal
                  <br />
                  {formatUsd(preview.first.interest_cents)} interest
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">Total interest</dt>
                <dd className="num">{formatUsd(preview.interest)}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">Last payment</dt>
                <dd className="num">
                  {formatDate(preview.last.due_date, { year: true })}
                  <br />
                  {formatUsd(preview.last.payment_cents)}
                </dd>
              </div>
            </dl>
          ) : (
            <p className="text-muted-foreground">Enter the principal, rate, term and first payment date to see the level payment and the schedule.</p>
          )}
        </div>

        <Field label="Notes" htmlFor="ln-notes">
          <Textarea id="ln-notes" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </Field>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={pending} onClick={submit}>
            {pending ? "Adding..." : preview ? `Add loan with ${preview.count} payments` : "Add loan"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
