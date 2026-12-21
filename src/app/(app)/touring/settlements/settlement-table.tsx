"use client";

import { ChevronRight, FileText, Landmark, Pencil, RotateCcw, Search, Unlink } from "lucide-react";
import Link from "next/link";
import { Fragment, useState } from "react";

import { Mask, Money } from "@/components/app/money";
import { Callout, Pill } from "@/components/app/pill";
import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { formatDate, formatMoney } from "@/lib/format";
import { cn } from "@/lib/utils";

import { Field } from "../_components/form-bits";
import { CERTIFICATE_STATUS, DEDUCTION_LABEL, SETTLEMENT_STATUS } from "../_components/labels";
import { matchDepositAction, reopenVarianceAction, resolveVarianceAction, unmatchDepositAction } from "./actions";
import { SettlementDialog } from "./settlement-dialog";
import type { EntityOption, SettlementView } from "./types";

type Open = { kind: "edit" | "find" | "resolve" | "unmatch"; row: SettlementView } | null;

const money = (cents: number, currency: string) => formatMoney(cents, { symbol: true, currency });

function varianceSentence(row: SettlementView): string {
  const v = row.variance_cents;
  if (v === null) return "Calculated once a bank deposit is matched.";
  if (v === 0) return "The deposit ties to the settlement to the cent.";
  const amount = money(Math.abs(v), row.currency);
  return v < 0 ? `The deposit is ${amount} less than the settlement.` : `The deposit is ${amount} more than the settlement.`;
}

/** Show-by-show tracker for one entity. Expanding a row shows the full chain from gross to variance. */
export function SettlementTable({ rows, entity, llm }: { rows: SettlementView[]; entity: EntityOption; llm: boolean }) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [open, setOpen] = useState<Open>(null);
  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const close = () => setOpen(null);

  return (
    // The container lets an open chain take the visible width of the card while the table scrolls sideways.
    <div className="@container">
      <Table className="text-[13px]">
        <TableHeader>
          <TableRow className="text-xs hover:bg-transparent [&>th]:leading-tight [&>th]:whitespace-normal">
            <TableHead className="w-8" />
            <TableHead>Show date</TableHead>
            <TableHead>Venue and city</TableHead>
            <TableHead>Promoter</TableHead>
            <TableHead className="text-right">Gross guarantee</TableHead>
            <TableHead className="text-right">Overage</TableHead>
            <TableHead className="text-right">Total deductions</TableHead>
            <TableHead className="text-right">Net per Settlement</TableHead>
            <TableHead className="text-right">Matched Bank Deposit</TableHead>
            <TableHead className="text-right">Variance</TableHead>
            <TableHead className="pr-4">Status</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => {
            const isOpen = expanded.has(row.id);
            const status = SETTLEMENT_STATUS[row.status];
            const waiting = row.status === "awaiting_settlement";
            return (
              <Fragment key={row.id}>
                <TableRow
                  data-settlement={row.id}
                  className={cn("cursor-pointer", isOpen && "bg-muted/40 hover:bg-muted/40")}
                  onClick={() => toggle(row.id)}
                >
                  <TableCell className="pl-3">
                    <button
                      type="button"
                      aria-expanded={isOpen}
                      aria-label={`${isOpen ? "Hide" : "Show"} the settlement chain for ${row.venue}`}
                      className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                      onClick={(e) => {
                        e.stopPropagation();
                        toggle(row.id);
                      }}
                    >
                      <ChevronRight className={cn("size-4 transition-transform", isOpen && "rotate-90")} />
                    </button>
                  </TableCell>
                  <TableCell>
                    <div className="num">{formatDate(row.show_date)}</div>
                    <div className="num text-xs text-muted-foreground">{row.show_date.slice(0, 4)}</div>
                  </TableCell>
                  <TableCell>
                    <div className="font-medium">{row.venue}</div>
                    <div className="text-xs text-muted-foreground">{[row.city, row.region].filter(Boolean).join(", ")}</div>
                  </TableCell>
                  <TableCell className="max-w-40 leading-snug whitespace-normal text-muted-foreground">{row.promoter}</TableCell>
                  <TableCell className="text-right">
                    <Money cents={waiting ? null : row.gross_guarantee_cents} />
                  </TableCell>
                  <TableCell className="text-right">
                    <Money cents={waiting ? null : row.overage_cents} />
                  </TableCell>
                  <TableCell className="text-right">
                    <Money cents={waiting ? null : -row.total_deductions_cents} />
                  </TableCell>
                  <TableCell className="text-right font-medium">
                    <Money cents={waiting ? null : row.net_per_settlement_cents} />
                  </TableCell>
                  <TableCell className="text-right">
                    <Money cents={row.matched_deposit_cents} />
                  </TableCell>
                  <TableCell className="text-right font-medium" data-testid="variance-cell">
                    <Money cents={row.variance_cents} variance />
                  </TableCell>
                  <TableCell className="pr-4">
                    <Pill tone={status.tone} dot={row.status === "matched" || row.status === "variance"}>
                      {status.label}
                    </Pill>
                  </TableCell>
                </TableRow>
                {isOpen ? (
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={11} className="bg-muted/25 p-0 whitespace-normal">
                      <div className="sticky left-0 w-[100cqw] max-w-full">
                        <Chain row={row} onOpen={(kind) => setOpen({ kind, row })} />
                      </div>
                    </TableCell>
                  </TableRow>
                ) : null}
              </Fragment>
            );
          })}
        </TableBody>
      </Table>

      {open?.kind === "edit" ? (
        <SettlementDialog open onOpenChange={(o) => !o && close()} entities={[entity]} initial={open.row} llm={llm} />
      ) : null}
      {open?.kind === "find" ? <FindDepositDialog row={open.row} onClose={close} /> : null}
      {open?.kind === "resolve" ? <ResolveDialog row={open.row} onClose={close} /> : null}
      {open?.kind === "unmatch" ? <UnmatchDialog row={open.row} onClose={close} /> : null}
    </div>
  );
}

// ---------------------------------------------------------------- the chain

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <li className="relative pl-9">
      <span className="num absolute top-0 left-0 flex size-6 items-center justify-center rounded-full border border-border bg-card text-[11px] font-semibold text-muted-foreground">
        {n}
      </span>
      <div className="pt-1 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">{title}</div>
      <div className="mt-1.5">{children}</div>
    </li>
  );
}

function Line({
  label,
  detail,
  cents,
  strong,
  className,
}: {
  label: React.ReactNode;
  detail?: React.ReactNode;
  cents: number | null;
  strong?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("flex items-baseline justify-between gap-4 py-0.5 text-[13px]", strong && "font-semibold", className)}>
      <span className="min-w-0">
        {label}
        {detail ? <span className="ml-2 text-[11px] font-normal text-muted-foreground">{detail}</span> : null}
      </span>
      <Money cents={cents} />
    </div>
  );
}

function Chain({ row, onOpen }: { row: SettlementView; onOpen: (kind: NonNullable<Open>["kind"]) => void }) {
  const reopen = useAction();
  const waiting = row.status === "awaiting_settlement";
  const hasWithholding = row.deductions.some((d) => d.kind === "withholding");
  const gross = row.gross_guarantee_cents + row.overage_cents;

  return (
    <div className="grid gap-6 px-4 py-4 lg:grid-cols-[minmax(0,34rem)_minmax(0,1fr)] lg:px-6">
      <ol className="relative grid gap-4 before:absolute before:top-3 before:bottom-3 before:left-3 before:w-px before:bg-border">
        <Step n={1} title="Gross guarantee and overage">
          {waiting ? (
            <p className="text-[13px] text-muted-foreground">Waiting for the signed settlement. No figures have been entered.</p>
          ) : (
            <>
              <Line label="Gross guarantee" cents={row.gross_guarantee_cents} />
              <Line label="Overage" cents={row.overage_cents} />
              <Line label="Gross" cents={gross} strong className="border-t border-border pt-1" />
            </>
          )}
        </Step>

        <Step n={2} title="Itemized deductions">
          {row.deductions.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">{waiting ? "None entered." : "No deductions on this settlement."}</p>
          ) : (
            <>
              {row.deductions.map((d, i) => (
                <Line key={i} label={d.label} detail={DEDUCTION_LABEL[d.kind]} cents={-d.amount_cents} />
              ))}
              <Line label="Total deductions" cents={-row.total_deductions_cents} strong className="border-t border-border pt-1" />
            </>
          )}
          {row.ledger.length > 0 ? (
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              Withholding ledger:
              {row.ledger.map((w) => (
                <Link key={w.id} href="/touring/withholding" className="rounded-full focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none">
                  <Pill tone={CERTIFICATE_STATUS[w.certificate_status].tone} solid={CERTIFICATE_STATUS[w.certificate_status].solid}>
                    {w.jurisdiction} {w.form}: {CERTIFICATE_STATUS[w.certificate_status].label}
                  </Pill>
                </Link>
              ))}
            </div>
          ) : hasWithholding ? (
            <p className="mt-1.5 text-[11px] text-muted-foreground">
              This withholding is not in the ledger yet.{" "}
              <Link href={`/touring/withholding?settlement=${row.id}`} className="font-medium text-foreground underline underline-offset-2">
                Add it to the withholding ledger
              </Link>
            </p>
          ) : null}
        </Step>

        <Step n={3} title="Net per Settlement">
          {waiting ? (
            <p className="text-[13px] text-muted-foreground">Not known until the settlement is entered.</p>
          ) : (
            <>
              <Line label="Gross less deductions" cents={row.net_per_settlement_cents} strong />
              <p className="mt-1 flex items-start gap-1.5 text-[11px] text-muted-foreground">
                <FileText className="mt-px size-3.5 shrink-0" />
                {row.document ? (
                  <span>
                    Source: settlement document <span className="font-medium text-foreground">{row.document.file_name}</span>
                  </span>
                ) : (
                  <span>Source: figures entered by hand. No settlement document is on file for this show.</span>
                )}
              </p>
            </>
          )}
        </Step>

        <Step n={4} title="Matched Bank Deposit">
          {row.deposit ? (
            <>
              <Line label="Deposit" cents={row.deposit.amount_cents} strong />
              <p className="mt-1 flex items-start gap-1.5 text-[11px] text-muted-foreground">
                <Landmark className="mt-px size-3.5 shrink-0" />
                <span>
                  {row.deposit.account_name} <Mask last4={row.deposit.account_mask} />, {formatDate(row.deposit.posted_date, { year: true })}, statement
                  line {row.deposit.line_no}: <span className="num break-words whitespace-normal text-foreground">{row.deposit.description}</span>
                </span>
              </p>
            </>
          ) : (
            <p className="text-[13px] text-muted-foreground">
              {waiting
                ? "Nothing is matched until the signed settlement is entered. A deposit is tied to a settlement's net, never to a guess."
                : "No deposit matched yet."}
            </p>
          )}
        </Step>

        <Step n={5} title="Variance (deposit less net per settlement)">
          <div className="flex items-baseline justify-between gap-4 text-[13px] font-semibold">
            <span>Variance</span>
            <Money cents={row.variance_cents} variance symbol currency={row.currency} />
          </div>
          <p className="mt-1 text-[11px] text-muted-foreground">
            {varianceSentence(row)}
            {row.status === "variance" ? " It is never adjusted away: it stays open until you record what explains it." : ""}
            {row.status === "resolved" ? " An explanation is on file. The variance amount is kept on the settlement." : ""}
          </p>
        </Step>
      </ol>

      <div className="grid content-start gap-3">
        {row.notes ? (
          <div className="rounded-lg border border-border bg-card px-3 py-2.5">
            <div className="text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">Notes</div>
            <p className="mt-1 text-[13px] whitespace-pre-line">{row.notes}</p>
          </div>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" className="bg-card" onClick={() => onOpen("edit")}>
            <Pencil /> {waiting ? "Enter settlement" : "Edit settlement"}
          </Button>
          {row.status === "awaiting_deposit" ? (
            <Button size="sm" onClick={() => onOpen("find")}>
              <Search /> Find deposit
            </Button>
          ) : null}
          {waiting ? (
            <Button size="sm" variant="outline" className="bg-card" disabled title="Enter the signed settlement first">
              <Search /> Find deposit
            </Button>
          ) : null}
          {row.status === "variance" ? (
            <Button size="sm" onClick={() => onOpen("resolve")}>
              Resolve with note
            </Button>
          ) : null}
          {row.deposit ? (
            <Button variant="outline" size="sm" className="bg-card" onClick={() => onOpen("unmatch")}>
              <Unlink /> Unmatch
            </Button>
          ) : null}
          {row.status === "resolved" ? (
            <Button variant="outline" size="sm" className="bg-card" disabled={reopen.pending} onClick={() => reopen.run(() => reopenVarianceAction(row.id))}>
              <RotateCcw /> Reopen variance
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- dialogs

function FindDepositDialog({ row, onClose }: { row: SettlementView; onClose: () => void }) {
  const { pending, run } = useAction();
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Find the deposit for {row.venue}</DialogTitle>
          <DialogDescription>
            Net per settlement <span className="num font-medium text-foreground">{money(row.net_per_settlement_cents, row.currency)}</span>, show on{" "}
            {formatDate(row.show_date, { year: true })}. Pick the deposit yourself: nothing is matched automatically, and a deposit that does not tie
            keeps its variance.
          </DialogDescription>
        </DialogHeader>
        {row.candidates.length === 0 ? (
          <Callout tone="idle" title="No deposit candidates on file">
            No deposit between {formatDate(row.search_from, { year: true })} and {formatDate(row.search_to, { year: true })} comes close to this net
            in the statement lines on file for this entity. Upload the statement that contains the deposit, then look again.
          </Callout>
        ) : (
          <ul className="grid gap-2">
            {row.candidates.map((c) => (
              <li key={c.line_id} className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3 sm:flex-row sm:items-center">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
                    <span className="num font-semibold">{money(c.amount_cents, row.currency)}</span>
                    {c.exact ? (
                      <Pill tone="ok" dot>
                        Ties exactly
                      </Pill>
                    ) : (
                      <Pill tone="bad" dot>
                        {money(Math.abs(c.variance_cents), row.currency)} {c.variance_cents < 0 ? "short" : "over"}
                      </Pill>
                    )}
                    <span className="text-xs text-muted-foreground">
                      {c.days_after_show === 0
                        ? "same day as the show"
                        : c.days_after_show > 0
                          ? `${c.days_after_show} ${c.days_after_show === 1 ? "day" : "days"} after the show`
                          : `${-c.days_after_show} ${c.days_after_show === -1 ? "day" : "days"} before the show`}
                    </span>
                  </div>
                  <div className="mt-1 text-xs text-muted-foreground">
                    {c.account_name} <Mask last4={c.account_mask} />, {formatDate(c.posted_date, { year: true })}, statement line {c.line_no}
                  </div>
                  <div className="num mt-0.5 truncate text-xs">{c.description}</div>
                </div>
                <Button size="sm" disabled={pending} onClick={() => run(() => matchDepositAction(row.id, c.line_id), { onDone: onClose })}>
                  Match this deposit
                </Button>
              </li>
            ))}
          </ul>
        )}
        <DialogFooter showCloseButton />
      </DialogContent>
    </Dialog>
  );
}

function ResolveDialog({ row, onClose }: { row: SettlementView; onClose: () => void }) {
  const { pending, run } = useAction();
  const [note, setNote] = useState("");
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Record what explains the variance</DialogTitle>
          <DialogDescription>
            {row.venue}: {varianceSentence(row)} Resolving documents the difference. It does not change the variance, and no entry is created to
            close it.
          </DialogDescription>
        </DialogHeader>
        <div className="flex items-baseline justify-between rounded-lg border border-bad-line bg-bad-soft px-3 py-2 text-sm">
          <span className="font-medium">Variance that stays on the settlement</span>
          <Money cents={row.variance_cents} variance symbol currency={row.currency} className="font-semibold" />
        </div>
        <Field label="What explains it (required)" htmlFor="resolve-note" hint="For example: revised settlement received, promoter short paid and will wire the balance, FX rounding.">
          <Textarea id="resolve-note" rows={3} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={pending || note.trim().length < 5} onClick={() => run(() => resolveVarianceAction(row.id, note), { onDone: onClose })}>
            {pending ? "Saving..." : "Record explanation"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function UnmatchDialog({ row, onClose }: { row: SettlementView; onClose: () => void }) {
  const { pending, run } = useAction();
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Unmatch this deposit?</DialogTitle>
          <DialogDescription>
            The {row.deposit ? money(row.deposit.amount_cents, row.currency) : ""} deposit on statement line {row.deposit?.line_no} is released and{" "}
            {row.venue} goes back to waiting for its deposit. The statement line itself is not changed.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={pending} onClick={() => run(() => unmatchDepositAction(row.id), { onDone: onClose })}>
            {pending ? "Unmatching..." : "Unmatch"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
