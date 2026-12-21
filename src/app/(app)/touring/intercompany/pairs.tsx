"use client";

import { ArrowRight, Check, Plus, ScanSearch, X } from "lucide-react";
import { Fragment, useState } from "react";
import { toast } from "sonner";

import { Mask, Money } from "@/components/app/money";
import { Pill } from "@/components/app/pill";
import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import type { IntercompanyPair } from "@/lib/db/types";
import { formatDate, formatUsd } from "@/lib/format";
import type { ManualPairInput } from "@/lib/services/touring";

import { centsFromInput, centsToInput, Field, NativeSelect } from "../_components/form-bits";
import { PAIR_KIND, PAIR_STATUS } from "../_components/labels";
import { addManualPairAction, confirmPairAction, rejectPairAction, scanIntercompanyAction } from "./actions";
import type { PairEntityOption, PairGroup, PairLineOption, PairSide, PairView } from "./types";

export function ScanButton({ clientId, month }: { clientId: string; month: string }) {
  const { pending, run } = useAction();
  return (
    <Button variant="outline" className="bg-card" disabled={pending} onClick={() => run(() => scanIntercompanyAction(clientId))}>
      <ScanSearch /> {pending ? "Scanning..." : `Scan ${month} for pairs`}
    </Button>
  );
}

function Side({ side, direction }: { side: PairSide; direction: "out" | "in" }) {
  return (
    <div className="max-w-64 min-w-44">
      <div className="flex flex-wrap items-center gap-1.5">
        <Pill tone="idle" title={side.entity_name}>
          {side.entity_short}
        </Pill>
        <span className="text-xs text-muted-foreground">{direction === "out" ? "paid from" : "received in"}</span>
      </div>
      <div className="mt-1 font-medium">
        {side.account_name} <Mask last4={side.account_mask} />
      </div>
      {side.line ? (
        <div className="mt-0.5 text-xs leading-snug text-muted-foreground">
          <span className="num">
            Line {side.line.line_no}, {formatDate(side.line.posted_date)}, {formatUsd(side.line.amount_cents)}
          </span>
          <div className="num break-words whitespace-normal">{side.line.description}</div>
        </div>
      ) : (
        <div className="mt-0.5 text-xs text-muted-foreground">No statement line cited</div>
      )}
    </div>
  );
}

/** Every pair through the month in scope, newest month first. Both sides are always labelled. */
export function PairsTable({ groups }: { groups: PairGroup[] }) {
  const { pending, run } = useAction();
  const [rejecting, setRejecting] = useState<PairView | null>(null);
  return (
    <>
      <Table className="text-[13px] [&_td]:align-top">
        <TableHeader>
          <TableRow className="text-xs hover:bg-transparent">
            <TableHead className="pl-4">Date</TableHead>
            <TableHead className="text-right">Amount</TableHead>
            <TableHead>From</TableHead>
            <TableHead className="w-6 px-0" />
            <TableHead>To</TableHead>
            <TableHead>Kind</TableHead>
            <TableHead className="pr-4">Status and decision</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {groups.map((g) => (
            <Fragment key={g.period}>
              <TableRow className="bg-muted/40 hover:bg-muted/40">
                <TableCell colSpan={7} className="pl-4 text-xs font-semibold">
                  {g.label}
                </TableCell>
              </TableRow>
              {g.rows.map((p) => {
                const status = PAIR_STATUS[p.status];
                return (
                  <TableRow key={p.id} data-pair={p.id} data-status={p.status}>
                    <TableCell className="num pl-4">{formatDate(p.txn_date, { year: true })}</TableCell>
                    <TableCell className="text-right font-medium">
                      <Money cents={p.amount_cents} />
                    </TableCell>
                    <TableCell className="whitespace-normal">
                      <Side side={p.from} direction="out" />
                    </TableCell>
                    <TableCell className="px-0 text-muted-foreground">
                      <ArrowRight className="mt-1 size-3.5" aria-label="to" />
                    </TableCell>
                    <TableCell className="whitespace-normal">
                      <Side side={p.to} direction="in" />
                    </TableCell>
                    <TableCell>{PAIR_KIND[p.kind]}</TableCell>
                    <TableCell className="min-w-64 pr-4 whitespace-normal">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <Pill tone={status.tone} dot={p.status === "suggested"}>
                          {status.label}
                        </Pill>
                        <div className="flex gap-1.5">
                          {p.status !== "confirmed" ? (
                            <Button
                              size="sm"
                              variant={p.status === "suggested" ? "default" : "ghost"}
                              disabled={pending}
                              onClick={() => run(() => confirmPairAction(p.id))}
                            >
                              <Check /> Confirm
                            </Button>
                          ) : null}
                          {p.status !== "rejected" ? (
                            <Button
                              size="sm"
                              variant={p.status === "suggested" ? "outline" : "ghost"}
                              className={p.status === "suggested" ? "bg-card" : "text-muted-foreground"}
                              disabled={pending}
                              onClick={() => setRejecting(p)}
                            >
                              <X /> Reject
                            </Button>
                          ) : null}
                        </div>
                      </div>
                      <div className="mt-1 text-xs text-muted-foreground">{p.detected_by === "auto" ? "Found by the scan" : "Entered by hand"}</div>
                      {p.note ? <p className="mt-1 max-w-80 text-xs leading-snug whitespace-pre-line text-muted-foreground">{p.note}</p> : null}
                    </TableCell>
                  </TableRow>
                );
              })}
            </Fragment>
          ))}
        </TableBody>
      </Table>
      {rejecting ? <RejectDialog pair={rejecting} onClose={() => setRejecting(null)} /> : null}
    </>
  );
}

function RejectDialog({ pair, onClose }: { pair: PairView; onClose: () => void }) {
  const { pending, run } = useAction();
  const [note, setNote] = useState("");
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Reject this pair</DialogTitle>
          <DialogDescription>
            <span className="num font-medium text-foreground">{formatUsd(pair.amount_cents)}</span> from {pair.from.entity_short} to {pair.to.entity_short}{" "}
            on {formatDate(pair.txn_date, { year: true })}.{" "}
            {pair.status === "confirmed"
              ? "It will leave the Due-To / Due-From schedule."
              : "A rejected pair stays in the table and never reaches the schedule."}
          </DialogDescription>
        </DialogHeader>
        <Field label="Why is this not an intercompany pair?" htmlFor="reject-note" hint="Required. Saved on the pair and in the audit log.">
          <Textarea id="reject-note" rows={3} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={pending || note.trim().length < 3} onClick={() => run(() => rejectPairAction(pair.id, note), { onDone: onClose })}>
            {pending ? "Saving..." : "Reject pair"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------- manual pair

const KINDS: IntercompanyPair["kind"][] = ["transfer", "card_payment", "paid_on_behalf"];

export function AddPairButton(props: {
  clientId: string;
  clientName: string;
  entities: PairEntityOption[];
  lines: PairLineOption[];
  month: string;
  defaultDate: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)} disabled={props.entities.length < 2}>
        <Plus /> Add a pair
      </Button>
      {open ? <AddPairDialog {...props} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function AddPairDialog({
  clientId,
  clientName,
  entities,
  lines,
  month,
  defaultDate,
  onClose,
}: {
  clientId: string;
  clientName: string;
  entities: PairEntityOption[];
  lines: PairLineOption[];
  month: string;
  defaultDate: string;
  onClose: () => void;
}) {
  const { pending, run } = useAction();
  const [fromAccount, setFromAccount] = useState("");
  const [toAccount, setToAccount] = useState("");
  const [date, setDate] = useState(defaultDate);
  const [amount, setAmount] = useState("");
  const [kind, setKind] = useState<IntercompanyPair["kind"]>("transfer");
  const [fromLine, setFromLine] = useState("");
  const [toLine, setToLine] = useState("");
  const [note, setNote] = useState("");

  const entityOf = (accountId: string) => entities.find((e) => e.accounts.some((a) => a.id === accountId));
  const fromEntity = entityOf(fromAccount);
  const cents = centsFromInput(amount);
  // Transfers and card payments are equal and opposite, so only lines of that amount are offered.
  const fits = (l: PairLineOption) => kind === "paid_on_behalf" || !cents || Math.abs(l.amount_cents) === cents;
  const outLines = lines.filter((l) => l.account_id === fromAccount && l.amount_cents < 0 && fits(l));
  const inLines = lines.filter((l) => l.account_id === toAccount && l.amount_cents > 0 && fits(l));
  const lineLabel = (l: PairLineOption) =>
    `Line ${l.line_no}, ${formatDate(l.posted_date)}, ${formatUsd(l.amount_cents)}: ${l.description.slice(0, 48)}`;

  const pickLine = (id: string, side: "from" | "to") => {
    if (side === "from") setFromLine(id);
    else setToLine(id);
    const line = lines.find((l) => l.id === id);
    if (!line) return;
    if (!amount.trim()) setAmount(centsToInput(Math.abs(line.amount_cents)));
    if (side === "from") setDate(line.posted_date);
  };

  const submit = () => {
    if (!fromAccount || !toAccount) return toast.error("Pick the account on each side.");
    if (cents === null || cents <= 0) return toast.error("Enter the amount.");
    if (!date) return toast.error("Enter the date.");
    if (!fromLine && !toLine && note.trim().length < 5) {
      return toast.error("Cite a statement line on at least one side, or say in the note what supports this pair.");
    }
    const input: ManualPairInput = {
      client_id: clientId,
      from_account_id: fromAccount,
      to_account_id: toAccount,
      txn_date: date,
      amount_cents: cents,
      kind,
      from_statement_line_id: fromLine || null,
      to_statement_line_id: toLine || null,
      note: note || null,
    };
    run(() => addManualPairAction(input), { onDone: onClose });
  };

  const accountOptions = (exceptEntityId?: string) =>
    entities.map((e) => (
      <optgroup key={e.id} label={e.label}>
        {e.accounts.map((a) => (
          <option key={a.id} value={a.id} disabled={e.id === exceptEntityId}>
            {a.label}
          </option>
        ))}
      </optgroup>
    ));

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Add an intercompany pair</DialogTitle>
          <DialogDescription>
            Money that moved between two entities of {clientName}. Entering it here is your confirmation, so it counts in the schedule right away.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Paid from" htmlFor="ic-from">
            <NativeSelect
              id="ic-from"
              value={fromAccount}
              onChange={(e) => {
                setFromAccount(e.target.value);
                setFromLine("");
                if (entityOf(e.target.value)?.id === entityOf(toAccount)?.id) {
                  setToAccount("");
                  setToLine("");
                }
              }}
            >
              <option value="">Pick an account</option>
              {accountOptions()}
            </NativeSelect>
          </Field>
          <Field label="Received in" htmlFor="ic-to" hint="An account of a different entity.">
            <NativeSelect
              id="ic-to"
              value={toAccount}
              onChange={(e) => {
                setToAccount(e.target.value);
                setToLine("");
              }}
            >
              <option value="">Pick an account</option>
              {accountOptions(fromEntity?.id)}
            </NativeSelect>
          </Field>
          <Field label="Kind" htmlFor="ic-kind">
            <NativeSelect id="ic-kind" value={kind} onChange={(e) => setKind(e.target.value as IntercompanyPair["kind"])}>
              {KINDS.map((k) => (
                <option key={k} value={k}>
                  {PAIR_KIND[k]}
                </option>
              ))}
            </NativeSelect>
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Date" htmlFor="ic-date">
              <Input id="ic-date" type="date" className="num" value={date} onChange={(e) => setDate(e.target.value)} />
            </Field>
            <Field label="Amount" htmlFor="ic-amount">
              <Input id="ic-amount" inputMode="decimal" placeholder="0.00" className="num text-right" value={amount} onChange={(e) => setAmount(e.target.value)} />
            </Field>
          </div>
          <Field label="Paying side statement line" htmlFor="ic-from-line" className="sm:col-span-2">
            <NativeSelect id="ic-from-line" value={fromLine} disabled={!fromAccount} onChange={(e) => pickLine(e.target.value, "from")}>
              <option value="">{fromAccount ? (outLines.length > 0 ? "Not cited" : `No unpaired money out in ${month}`) : "Pick the paying account first"}</option>
              {outLines.map((l) => (
                <option key={l.id} value={l.id}>
                  {lineLabel(l)}
                </option>
              ))}
            </NativeSelect>
          </Field>
          <Field
            label="Receiving side statement line"
            htmlFor="ic-to-line"
            className="sm:col-span-2"
            hint={`Lines are from the ${month} statements and are not part of another pair. A line is never changed to make a pair agree.`}
          >
            <NativeSelect id="ic-to-line" value={toLine} disabled={!toAccount} onChange={(e) => pickLine(e.target.value, "to")}>
              <option value="">{toAccount ? (inLines.length > 0 ? "Not cited" : `No unpaired money in during ${month}`) : "Pick the receiving account first"}</option>
              {inLines.map((l) => (
                <option key={l.id} value={l.id}>
                  {lineLabel(l)}
                </option>
              ))}
            </NativeSelect>
          </Field>
        </div>
        <Field label="Note" htmlFor="ic-note" hint="Required when no statement line is cited: say what supports this pair.">
          <Textarea id="ic-note" rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={pending} onClick={submit}>
            {pending ? "Adding..." : "Add and confirm pair"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
