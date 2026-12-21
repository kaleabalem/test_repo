"use client";

import { Plus, Sparkles, Trash2 } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { Money } from "@/components/app/money";
import { Callout } from "@/components/app/pill";
import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type { DeductionKind } from "@/lib/db/types";
import { netPerSettlement, sumDeductions } from "@/lib/engine/music";
import { formatMoney } from "@/lib/format";
import type { SettlementExtraction, SettlementInput } from "@/lib/services/touring";

import { centsFromInput, centsToInput, Field, NativeSelect } from "../_components/form-bits";
import { DEDUCTION_KINDS, DEDUCTION_LABEL } from "../_components/labels";
import { extractSettlementAction, saveSettlementAction } from "./actions";
import type { EntityOption, SettlementView } from "./types";

interface DeductionDraft {
  key: number;
  kind: DeductionKind;
  label: string;
  amount: string;
}

interface Draft {
  entityId: string;
  showDate: string;
  venue: string;
  city: string;
  region: string;
  promoter: string;
  currency: string;
  gross: string;
  overage: string;
  deductions: DeductionDraft[];
  expectedAccountId: string;
  notes: string;
  documentId: string | null;
}

let nextKey = 1;

function draftFrom(initial: SettlementView | undefined, entities: EntityOption[]): Draft {
  if (!initial) {
    const first = entities[0];
    return {
      entityId: first?.id ?? "",
      showDate: "",
      venue: "",
      city: "",
      region: "",
      promoter: "",
      currency: "USD",
      gross: "",
      overage: "",
      deductions: [],
      expectedAccountId: first?.accounts[0]?.id ?? "",
      notes: "",
      documentId: null,
    };
  }
  return {
    entityId: initial.entity_id,
    showDate: initial.show_date,
    venue: initial.venue,
    city: initial.city,
    region: initial.region,
    promoter: initial.promoter ?? "",
    currency: initial.currency,
    gross: centsToInput(initial.gross_guarantee_cents),
    overage: centsToInput(initial.overage_cents),
    deductions: initial.deductions.map((d) => ({ key: nextKey++, kind: d.kind, label: d.label, amount: centsToInput(d.amount_cents) })),
    expectedAccountId: initial.expected_account_id ?? "",
    notes: initial.notes ?? "",
    documentId: initial.document?.id ?? null,
  };
}

/**
 * Add or edit a show settlement. The net is recomputed from the line items as
 * the CPA types and again on the server. A settlement PDF can be read by Claude
 * to prefill the form, but nothing is saved until the CPA reviews it.
 */
export function SettlementDialog({
  open,
  onOpenChange,
  entities,
  initial,
  llm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  entities: EntityOption[];
  initial?: SettlementView;
  llm: boolean;
}) {
  const [draft, setDraft] = useState<Draft>(() => draftFrom(initial, entities));
  const [extraction, setExtraction] = useState<SettlementExtraction | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const save = useAction();
  const extract = useAction();
  const editing = Boolean(initial);
  const entity = entities.find((e) => e.id === draft.entityId);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((d) => ({ ...d, [key]: value }));

  const figures = useMemo(() => {
    const gross = centsFromInput(draft.gross);
    const overage = centsFromInput(draft.overage);
    const amounts = draft.deductions.map((d) => centsFromInput(d.amount));
    if (gross === null || overage === null || amounts.some((a) => a === null)) return null;
    const deductions = draft.deductions.map((d, i) => ({ kind: d.kind, label: d.label, amount_cents: amounts[i] ?? 0 }));
    return {
      gross,
      overage,
      deductions,
      totalDeductions: sumDeductions(deductions),
      net: netPerSettlement({ gross_guarantee_cents: gross, overage_cents: overage, deductions }),
    };
  }, [draft.gross, draft.overage, draft.deductions]);

  const setDeduction = (key: number, patch: Partial<DeductionDraft>) =>
    set(
      "deductions",
      draft.deductions.map((d) => (d.key === key ? { ...d, ...patch } : d)),
    );

  const runExtract = () => {
    const file = fileRef.current?.files?.[0];
    if (!file) {
      toast.error("Choose a settlement PDF first.");
      return;
    }
    const form = new FormData();
    form.set("entity_id", draft.entityId);
    form.set("file", file);
    extract.run(() => extractSettlementAction(form), {
      onDone: (data) => {
        if (!data) return;
        setExtraction(data);
        setDraft((d) => ({
          ...d,
          showDate: data.show_date ?? d.showDate,
          venue: data.venue ?? d.venue,
          city: data.city ?? d.city,
          region: data.region ?? d.region,
          promoter: data.promoter ?? d.promoter,
          currency: data.currency || d.currency,
          gross: centsToInput(data.gross_guarantee_cents),
          overage: centsToInput(data.overage_cents),
          deductions: data.deductions.map((x) => ({ key: nextKey++, kind: x.kind, label: x.label, amount: centsToInput(x.amount_cents) })),
          documentId: data.document_id,
          notes: [d.notes, data.notes].filter(Boolean).join("\n"),
        }));
      },
    });
  };

  const submit = () => {
    if (!draft.entityId) return toast.error("Pick the entity this settlement belongs to.");
    if (!draft.showDate) return toast.error("Enter the show date.");
    if (!draft.venue.trim()) return toast.error("Enter the venue.");
    if (!figures) return toast.error("One of the amounts is not a number.");
    if (figures.deductions.some((d) => !d.label.trim() || d.amount_cents <= 0)) {
      return toast.error("Every deduction needs a label and an amount above zero.");
    }
    const input: SettlementInput = {
      entity_id: draft.entityId,
      show_date: draft.showDate,
      venue: draft.venue,
      city: draft.city,
      region: draft.region,
      promoter: draft.promoter || null,
      currency: draft.currency,
      gross_guarantee_cents: figures.gross,
      overage_cents: figures.overage,
      deductions: figures.deductions,
      expected_account_id: draft.expectedAccountId || null,
      document_id: draft.documentId,
      notes: draft.notes || null,
    };
    save.run(() => saveSettlementAction(input, initial?.id ?? null), { onDone: () => onOpenChange(false) });
  };

  const printed = extraction?.net_printed_cents ?? null;
  const money = (cents: number) => formatMoney(cents, { symbol: true, currency: draft.currency });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[92dvh] gap-0 overflow-hidden p-0 sm:max-w-2xl">
        <DialogHeader className="border-b border-border p-4">
          <DialogTitle>{editing ? `Edit settlement: ${initial?.venue}` : "Add a show settlement"}</DialogTitle>
          <DialogDescription>
            Enter the settlement as signed. The net is recomputed from the line items, and it is the figure the bank deposit is tied to.
          </DialogDescription>
        </DialogHeader>

        <div className="scroll-thin grid max-h-[calc(92dvh-9.5rem)] gap-4 overflow-y-auto p-4">
          <div className="rounded-lg border border-border bg-muted/40 p-3">
            <div className="flex items-center gap-2 text-xs font-semibold">
              <Sparkles className="size-3.5 text-ai" /> Extract from settlement PDF
            </div>
            {llm ? (
              <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center">
                <Input ref={fileRef} type="file" accept="application/pdf" aria-label="Settlement PDF" className="bg-card sm:flex-1" />
                <Button type="button" variant="outline" className="bg-card" disabled={extract.pending || !draft.entityId} onClick={runExtract}>
                  {extract.pending ? "Reading..." : "Read with Claude"}
                </Button>
              </div>
            ) : (
              <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center">
                <Input type="file" accept="application/pdf" aria-label="Settlement PDF" className="bg-card sm:flex-1" disabled />
                <Button type="button" variant="outline" className="bg-card" disabled>
                  Read with Claude
                </Button>
              </div>
            )}
            <p className="mt-2 text-[11px] leading-snug text-muted-foreground">
              {llm
                ? "Claude itemizes the PDF and fills the form below. Review every figure: nothing is saved until you save it. The PDF is filed in the vault for this entity."
                : "Reading a settlement PDF needs Claude, and no API key is configured (ANTHROPIC_API_KEY). Enter the figures by hand below."}
            </p>
          </div>

          {extraction ? (
            <Callout tone="ai" title={`Read from ${extraction.file_name}`}>
              Check each line against the document before saving.
              {extraction.withholding_jurisdiction ? ` Tax was withheld for ${extraction.withholding_jurisdiction}: add it to the withholding ledger after saving.` : ""}
            </Callout>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Entity" htmlFor="st-entity" hint={editing ? "A settlement stays with its entity." : undefined}>
              <NativeSelect
                id="st-entity"
                value={draft.entityId}
                disabled={editing}
                onChange={(e) => {
                  const next = entities.find((x) => x.id === e.target.value);
                  setDraft((d) => ({ ...d, entityId: e.target.value, expectedAccountId: next?.accounts[0]?.id ?? "" }));
                }}
              >
                {entities.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.label}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field label="Show date" htmlFor="st-date">
              <Input id="st-date" type="date" className="num" value={draft.showDate} onChange={(e) => set("showDate", e.target.value)} />
            </Field>
            <Field label="Venue" htmlFor="st-venue">
              <Input id="st-venue" value={draft.venue} onChange={(e) => set("venue", e.target.value)} />
            </Field>
            <div className="grid grid-cols-[1fr_6rem] gap-3">
              <Field label="City" htmlFor="st-city">
                <Input id="st-city" value={draft.city} onChange={(e) => set("city", e.target.value)} />
              </Field>
              <Field label="State or country" htmlFor="st-region">
                <Input id="st-region" value={draft.region} onChange={(e) => set("region", e.target.value)} />
              </Field>
            </div>
            <Field label="Promoter" htmlFor="st-promoter">
              <Input id="st-promoter" value={draft.promoter} onChange={(e) => set("promoter", e.target.value)} />
            </Field>
            <Field label="Deposit expected in" htmlFor="st-account" hint="Deposit candidates are searched in this account.">
              <NativeSelect id="st-account" value={draft.expectedAccountId} onChange={(e) => set("expectedAccountId", e.target.value)}>
                <option value="">Any account of this entity</option>
                {(entity?.accounts ?? []).map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label}
                  </option>
                ))}
              </NativeSelect>
            </Field>
          </div>

          <div className="grid grid-cols-[1fr_1fr_5rem] gap-3">
            <Field label="Gross guarantee" htmlFor="st-gross">
              <Input id="st-gross" inputMode="decimal" placeholder="0.00" className="num text-right" value={draft.gross} onChange={(e) => set("gross", e.target.value)} />
            </Field>
            <Field label="Overage" htmlFor="st-overage">
              <Input id="st-overage" inputMode="decimal" placeholder="0.00" className="num text-right" value={draft.overage} onChange={(e) => set("overage", e.target.value)} />
            </Field>
            <Field label="Currency" htmlFor="st-currency">
              <Input id="st-currency" maxLength={3} className="num uppercase" value={draft.currency} onChange={(e) => set("currency", e.target.value.toUpperCase())} />
            </Field>
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-xs font-medium text-muted-foreground">Itemized deductions</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="bg-card"
                onClick={() => set("deductions", [...draft.deductions, { key: nextKey++, kind: "agency_commission", label: "", amount: "" }])}
              >
                <Plus /> Add deduction
              </Button>
            </div>
            {draft.deductions.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border px-3 py-3 text-xs text-muted-foreground">
                No deductions yet. Add each one as printed: agency commission, venue costs, production, VAT, withholding, merch or VIP splits.
              </p>
            ) : (
              <ul className="grid gap-2">
                {draft.deductions.map((d, i) => (
                  <li key={d.key} className="grid grid-cols-[1fr_auto] gap-2 sm:grid-cols-[10.5rem_1fr_7.5rem_auto]">
                    <NativeSelect
                      aria-label={`Kind of deduction ${i + 1}`}
                      className="col-span-2 sm:col-span-1"
                      value={d.kind}
                      onChange={(e) => {
                        const kind = e.target.value as DeductionKind;
                        setDeduction(d.key, { kind, label: d.label || DEDUCTION_LABEL[kind] });
                      }}
                    >
                      {DEDUCTION_KINDS.map((k) => (
                        <option key={k} value={k}>
                          {DEDUCTION_LABEL[k]}
                        </option>
                      ))}
                    </NativeSelect>
                    <Input
                      aria-label={`Label of deduction ${i + 1}`}
                      placeholder="Label as printed"
                      className="col-span-2 sm:col-span-1"
                      value={d.label}
                      onChange={(e) => setDeduction(d.key, { label: e.target.value })}
                    />
                    <Input
                      aria-label={`Amount of deduction ${i + 1}`}
                      inputMode="decimal"
                      placeholder="0.00"
                      className="num text-right"
                      value={d.amount}
                      onChange={(e) => setDeduction(d.key, { amount: e.target.value })}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove deduction ${i + 1}`}
                      onClick={() => set("deductions", draft.deductions.filter((x) => x.key !== d.key))}
                    >
                      <Trash2 />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="rounded-lg border border-border bg-muted/40 px-3 py-2.5 text-sm">
            {figures ? (
              <dl className="grid gap-1">
                <div className="flex justify-between gap-3 text-muted-foreground">
                  <dt>Gross guarantee plus overage</dt>
                  <dd>
                    <Money cents={figures.gross + figures.overage} />
                  </dd>
                </div>
                <div className="flex justify-between gap-3 text-muted-foreground">
                  <dt>Total deductions</dt>
                  <dd>
                    <Money cents={-figures.totalDeductions} />
                  </dd>
                </div>
                <div className="flex justify-between gap-3 border-t border-border pt-1 font-semibold">
                  <dt>Net per Settlement (computed)</dt>
                  <dd data-testid="computed-net">
                    <Money cents={figures.net} symbol currency={draft.currency} />
                  </dd>
                </div>
                {printed !== null ? (
                  <div className="flex justify-between gap-3 text-muted-foreground">
                    <dt>Net printed on the PDF</dt>
                    <dd>
                      <Money cents={printed} symbol currency={draft.currency} />
                    </dd>
                  </div>
                ) : null}
              </dl>
            ) : (
              <span className="text-bad">One of the amounts is not a number.</span>
            )}
          </div>

          {figures && printed !== null && printed !== figures.net ? (
            <Callout tone="bad" title={`Printed net and computed net differ by ${money(Math.abs(printed - figures.net))}`}>
              The PDF prints {money(printed)} and the line items add up to {money(figures.net)}. The tracker uses the computed net. Check the
              line items against the document: the printed figure is never substituted in.
            </Callout>
          ) : null}

          <Field label="Notes" htmlFor="st-notes">
            <Textarea id="st-notes" rows={2} value={draft.notes} onChange={(e) => set("notes", e.target.value)} />
          </Field>
        </div>

        <DialogFooter className="m-0 rounded-none">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="button" disabled={save.pending || !figures} onClick={submit}>
            {save.pending ? "Saving..." : editing ? "Save settlement" : "Add settlement"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Page-level button that opens the dialog for a new settlement. */
export function AddSettlementButton({ entities, llm }: { entities: EntityOption[]; llm: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)} disabled={entities.length === 0}>
        <Plus /> Add settlement
      </Button>
      {open ? <SettlementDialog open onOpenChange={setOpen} entities={entities} llm={llm} /> : null}
    </>
  );
}
