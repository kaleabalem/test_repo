"use client";

import { Pencil, Plus } from "lucide-react";
import Link from "next/link";
import { Fragment, useState } from "react";
import { toast } from "sonner";

import { Money } from "@/components/app/money";
import { Pill } from "@/components/app/pill";
import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import type { CertificateStatus } from "@/lib/db/types";
import { formatDate, formatUsd } from "@/lib/format";
import type { WithholdingInput } from "@/lib/services/touring";

import { centsFromInput, centsToInput, Field, NativeSelect } from "../_components/form-bits";
import { CERTIFICATE_STATUS, CERTIFICATE_STATUSES } from "../_components/labels";
import { addWithholdingAction, saveWithholdingNotesAction, setCertificateStatusAction } from "./actions";
import type { WithholdingEntityOption, WithholdingView } from "./types";

export interface WithholdingGroup {
  key: string;
  tax_year: number;
  jurisdiction: string;
  rows: WithholdingView[];
  withheld_cents: number;
  /** Withheld with no certificate in hand yet (not requested or requested). */
  outstanding_cents: number;
}

const NEXT: Record<CertificateStatus, CertificateStatus> = {
  not_requested: "requested",
  requested: "received",
  received: "applied_to_return",
  applied_to_return: "applied_to_return",
};

const NEXT_LABEL: Record<CertificateStatus, string> = {
  not_requested: "Mark requested",
  requested: "Mark received",
  received: "Mark applied",
  applied_to_return: "Change status",
};

const STEP_DATE_LABEL: Record<CertificateStatus, string> = {
  not_requested: "",
  requested: "Date requested",
  received: "Date received",
  applied_to_return: "Date applied to the return",
};

type Open = { kind: "status" | "notes"; row: WithholdingView } | null;

/** One entity's ledger, grouped by tax year and jurisdiction. */
export function WithholdingTable({ groups, today }: { groups: WithholdingGroup[]; today: string }) {
  const [open, setOpen] = useState<Open>(null);
  return (
    <>
      <Table className="text-[13px]">
        <TableHeader>
          <TableRow className="text-xs hover:bg-transparent">
            <TableHead className="pl-4">Show date</TableHead>
            <TableHead>Payer</TableHead>
            <TableHead className="text-right">Gross</TableHead>
            <TableHead className="text-right">Amount withheld</TableHead>
            <TableHead>Form</TableHead>
            <TableHead>Certificate</TableHead>
            <TableHead className="pr-4 text-right">Next step</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {groups.map((g) => (
            <Fragment key={g.key}>
              <TableRow className="bg-muted/40 hover:bg-muted/40">
                <TableCell colSpan={3} className="pl-4 text-xs font-semibold">
                  {g.jurisdiction} <span className="num ml-1 font-medium text-muted-foreground">tax year {g.tax_year}</span>
                </TableCell>
                <TableCell className="text-right text-xs font-semibold">
                  <Money cents={g.withheld_cents} />
                </TableCell>
                <TableCell colSpan={3} className="pr-4 text-xs text-muted-foreground">
                  {g.outstanding_cents > 0 ? (
                    <>
                      <span className="num font-medium text-warn">{formatUsd(g.outstanding_cents)}</span> still without a certificate
                    </>
                  ) : (
                    "Every certificate is in hand"
                  )}
                </TableCell>
              </TableRow>
              {g.rows.map((row) => {
                const status = CERTIFICATE_STATUS[row.certificate_status];
                return (
                  <TableRow key={row.id} data-withholding={row.id}>
                    <TableCell className="num pl-4 align-top">{row.show_date ? formatDate(row.show_date, { year: true }) : ""}</TableCell>
                    <TableCell className="max-w-72 align-top whitespace-normal">
                      <div className="font-medium">{row.payer}</div>
                      {row.settlement ? (
                        <Link href="/touring/settlements" className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
                          Settlement: {row.settlement.label}
                        </Link>
                      ) : (
                        <div className="text-xs text-muted-foreground">Not linked to a settlement</div>
                      )}
                      {row.notes ? <p className="mt-1 text-xs leading-snug whitespace-pre-line text-muted-foreground">{row.notes}</p> : null}
                    </TableCell>
                    <TableCell className="text-right align-top">
                      <Money cents={row.gross_cents} blankZero />
                    </TableCell>
                    <TableCell className="text-right align-top font-medium">
                      <Money cents={row.withheld_cents} />
                    </TableCell>
                    <TableCell className="align-top">{row.form}</TableCell>
                    <TableCell className="align-top">
                      <Pill tone={status.tone} solid={status.solid} dot={row.certificate_status === "requested"}>
                        {status.label}
                      </Pill>
                      <div className="num mt-1 grid gap-0.5 text-[11px] text-muted-foreground">
                        {row.requested_on ? <span>Requested {formatDate(row.requested_on, { year: true })}</span> : null}
                        {row.received_on ? <span>Received {formatDate(row.received_on, { year: true })}</span> : null}
                        {row.applied_on ? <span>Applied {formatDate(row.applied_on, { year: true })}</span> : null}
                      </div>
                    </TableCell>
                    <TableCell className="pr-4 align-top">
                      <div className="flex justify-end gap-1.5">
                        <Button
                          size="sm"
                          variant={row.certificate_status === "applied_to_return" ? "ghost" : "outline"}
                          className={row.certificate_status === "applied_to_return" ? "text-muted-foreground" : "bg-card"}
                          onClick={() => setOpen({ kind: "status", row })}
                        >
                          {NEXT_LABEL[row.certificate_status]}
                        </Button>
                        <Button size="icon-sm" variant="ghost" aria-label={`Edit notes for ${row.payer}`} onClick={() => setOpen({ kind: "notes", row })}>
                          <Pencil />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </Fragment>
          ))}
        </TableBody>
      </Table>
      {open?.kind === "status" ? <CertificateDialog row={open.row} today={today} onClose={() => setOpen(null)} /> : null}
      {open?.kind === "notes" ? <NotesDialog row={open.row} onClose={() => setOpen(null)} /> : null}
    </>
  );
}

function CertificateDialog({ row, today, onClose }: { row: WithholdingView; today: string; onClose: () => void }) {
  const { pending, run } = useAction();
  const [status, setStatus] = useState<CertificateStatus>(NEXT[row.certificate_status]);
  const [on, setOn] = useState(today);
  const goingBack = CERTIFICATE_STATUSES.indexOf(status) < CERTIFICATE_STATUSES.indexOf(row.certificate_status);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Certificate status</DialogTitle>
          <DialogDescription>
            {row.jurisdiction} {row.form}, {row.payer}: <span className="num font-medium text-foreground">{formatUsd(row.withheld_cents)}</span>{" "}
            withheld. Currently {CERTIFICATE_STATUS[row.certificate_status].label}.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Status" htmlFor="cert-status">
            <NativeSelect id="cert-status" value={status} onChange={(e) => setStatus(e.target.value as CertificateStatus)}>
              {CERTIFICATE_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {CERTIFICATE_STATUS[s].label}
                </option>
              ))}
            </NativeSelect>
          </Field>
          {status === "not_requested" ? null : (
            <Field label={STEP_DATE_LABEL[status]} htmlFor="cert-date">
              <Input id="cert-date" type="date" className="num" max={today} value={on} onChange={(e) => setOn(e.target.value)} />
            </Field>
          )}
        </div>
        {goingBack ? (
          <p className="text-xs text-muted-foreground">Moving back clears the dates of the later steps.</p>
        ) : status === row.certificate_status ? (
          <p className="text-xs text-muted-foreground">This corrects the date of the current step.</p>
        ) : null}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={pending || (status !== "not_requested" && !on)}
            onClick={() => run(() => setCertificateStatusAction(row.id, status, status === "not_requested" ? null : on), { onDone: onClose })}
          >
            {pending ? "Saving..." : "Save status"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function NotesDialog({ row, onClose }: { row: WithholdingView; onClose: () => void }) {
  const { pending, run } = useAction();
  const [notes, setNotes] = useState(row.notes ?? "");
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Notes</DialogTitle>
          <DialogDescription>
            {row.jurisdiction} {row.form}, {row.payer}
          </DialogDescription>
        </DialogHeader>
        <Field label="Notes" htmlFor="wh-notes" hint="How the tax is recovered, who issues the certificate, what is still missing.">
          <Textarea id="wh-notes" rows={4} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </Field>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={pending} onClick={() => run(() => saveWithholdingNotesAction(row.id, notes), { onDone: onClose })}>
            {pending ? "Saving..." : "Save notes"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------- add item

interface Draft {
  entityId: string;
  settlementId: string;
  jurisdiction: string;
  form: string;
  taxYear: string;
  showDate: string;
  payer: string;
  gross: string;
  withheld: string;
  notes: string;
}

function prefill(draft: Draft, entities: WithholdingEntityOption[], settlementId: string): Draft {
  const s = entities.find((e) => e.id === draft.entityId)?.settlements.find((x) => x.id === settlementId);
  if (!s) return { ...draft, settlementId: "" };
  return {
    ...draft,
    settlementId,
    showDate: s.show_date,
    taxYear: s.show_date.slice(0, 4),
    payer: s.promoter ?? draft.payer,
    gross: centsToInput(s.gross_cents),
    withheld: centsToInput(s.withheld_cents),
    jurisdiction: draft.jurisdiction || s.jurisdiction_hint,
  };
}

export function AddWithholdingButton({
  entities,
  jurisdictions,
  forms,
  today,
  linkSettlementId,
}: {
  entities: WithholdingEntityOption[];
  jurisdictions: string[];
  forms: string[];
  today: string;
  /** Opens the dialog linked to this settlement (arriving from the settlement tracker). */
  linkSettlementId: string | null;
}) {
  const linkedEntity = linkSettlementId ? entities.find((e) => e.settlements.some((s) => s.id === linkSettlementId)) : undefined;
  const [open, setOpen] = useState(Boolean(linkedEntity));
  return (
    <>
      <Button onClick={() => setOpen(true)} disabled={entities.length === 0}>
        <Plus /> Add withholding
      </Button>
      {open ? (
        <AddDialog
          entities={entities}
          jurisdictions={jurisdictions}
          forms={forms}
          today={today}
          initialEntityId={linkedEntity?.id ?? entities[0]?.id ?? ""}
          initialSettlementId={linkedEntity ? linkSettlementId : null}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

function AddDialog({
  entities,
  jurisdictions,
  forms,
  today,
  initialEntityId,
  initialSettlementId,
  onClose,
}: {
  entities: WithholdingEntityOption[];
  jurisdictions: string[];
  forms: string[];
  today: string;
  initialEntityId: string;
  initialSettlementId: string | null;
  onClose: () => void;
}) {
  const { pending, run } = useAction();
  const [draft, setDraft] = useState<Draft>(() => {
    const blank: Draft = {
      entityId: initialEntityId,
      settlementId: "",
      jurisdiction: "",
      form: "",
      taxYear: today.slice(0, 4),
      showDate: "",
      payer: "",
      gross: "",
      withheld: "",
      notes: "",
    };
    return initialSettlementId ? prefill(blank, entities, initialSettlementId) : blank;
  });
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  const entity = entities.find((e) => e.id === draft.entityId);
  const linked = entity?.settlements.find((s) => s.id === draft.settlementId);

  const submit = () => {
    const gross = centsFromInput(draft.gross);
    const withheld = centsFromInput(draft.withheld);
    if (!draft.jurisdiction.trim()) return toast.error("Enter the jurisdiction.");
    if (!draft.payer.trim()) return toast.error("Enter the payer.");
    if (gross === null || withheld === null) return toast.error("One of the amounts is not a number.");
    if (withheld <= 0) return toast.error("Enter the amount withheld.");
    const input: WithholdingInput = {
      entity_id: draft.entityId,
      settlement_id: draft.settlementId || null,
      jurisdiction: draft.jurisdiction,
      form: draft.form,
      tax_year: Number(draft.taxYear),
      show_date: draft.showDate || null,
      payer: draft.payer,
      gross_cents: gross,
      withheld_cents: withheld,
      notes: draft.notes || null,
    };
    run(() => addWithholdingAction(input), { onDone: onClose });
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Add withholding to the ledger</DialogTitle>
          <DialogDescription>
            Every dollar withheld is tracked until its certificate is applied to a return. Link the settlement it came from to prefill the figures.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Entity" htmlFor="wh-entity">
            <NativeSelect
              id="wh-entity"
              value={draft.entityId}
              onChange={(e) => setDraft((d) => ({ ...d, entityId: e.target.value, settlementId: "" }))}
            >
              {entities.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.label}
                </option>
              ))}
            </NativeSelect>
          </Field>
          <Field label="Settlement (optional)" htmlFor="wh-settlement">
            <NativeSelect id="wh-settlement" value={draft.settlementId} onChange={(e) => setDraft((d) => prefill(d, entities, e.target.value))}>
              <option value="">Not linked</option>
              {(entity?.settlements ?? []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </NativeSelect>
          </Field>
          <Field label="Jurisdiction" htmlFor="wh-jurisdiction" hint="State or country, for example California, Minnesota, Canada, United Kingdom.">
            <Input id="wh-jurisdiction" list="wh-jurisdictions" value={draft.jurisdiction} onChange={(e) => set("jurisdiction", e.target.value)} />
            <datalist id="wh-jurisdictions">
              {jurisdictions.map((j) => (
                <option key={j} value={j} />
              ))}
            </datalist>
          </Field>
          <Field label="Form" htmlFor="wh-form" hint="For example 592-B, NR4 / Reg 105, FEU.">
            <Input id="wh-form" list="wh-forms" value={draft.form} onChange={(e) => set("form", e.target.value)} />
            <datalist id="wh-forms">
              {forms.map((f) => (
                <option key={f} value={f} />
              ))}
            </datalist>
          </Field>
          <Field label="Payer" htmlFor="wh-payer">
            <Input id="wh-payer" value={draft.payer} onChange={(e) => set("payer", e.target.value)} />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Show date" htmlFor="wh-date">
              <Input id="wh-date" type="date" className="num" value={draft.showDate} onChange={(e) => set("showDate", e.target.value)} />
            </Field>
            <Field label="Tax year" htmlFor="wh-year">
              <Input id="wh-year" inputMode="numeric" maxLength={4} className="num" value={draft.taxYear} onChange={(e) => set("taxYear", e.target.value)} />
            </Field>
          </div>
          <Field label="Gross" htmlFor="wh-gross">
            <Input id="wh-gross" inputMode="decimal" placeholder="0.00" className="num text-right" value={draft.gross} onChange={(e) => set("gross", e.target.value)} />
          </Field>
          <Field label="Amount withheld" htmlFor="wh-withheld">
            <Input id="wh-withheld" inputMode="decimal" placeholder="0.00" className="num text-right" value={draft.withheld} onChange={(e) => set("withheld", e.target.value)} />
          </Field>
        </div>
        {linked ? (
          <p className="text-xs text-muted-foreground">
            Prefilled from the settlement for {linked.label}: gross {formatUsd(linked.gross_cents)},{" "}
            {linked.withheld_cents > 0
              ? `withholding deductions ${formatUsd(linked.withheld_cents)}.`
              : "which lists no withholding deduction. Enter the amount from the certificate."}
            {linked.in_ledger.length > 0 ? ` Already in the ledger for this show: ${linked.in_ledger.join(", ")}.` : ""}
          </p>
        ) : null}
        <Field label="Notes" htmlFor="wh-new-notes">
          <Textarea id="wh-new-notes" rows={2} value={draft.notes} onChange={(e) => set("notes", e.target.value)} />
        </Field>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={pending} onClick={submit}>
            {pending ? "Adding..." : "Add to ledger"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
