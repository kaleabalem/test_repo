"use client";

import { useId, useState } from "react";

import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toCents } from "@/lib/format";

import { saveManualBalancesAction } from "./actions";

export interface BalancesTarget {
  documentId: string;
  fileName: string;
  /** "MV Music Operating Checking ...4471, Nov 2026" */
  label: string;
  isCard: boolean;
  defaultEndDate: string;
}

/**
 * Opening and ending balance keyed from the statement by the CPA, for a PDF
 * that has not been read or a CSV that carries no balances. The figures are
 * saved exactly as entered: nothing is derived, netted or adjusted.
 */
export function BalancesDialog({ target, onClose, onSaved }: { target: BalancesTarget | null; onClose: () => void; onSaved?: (documentId: string) => void }) {
  return (
    <Dialog open={target !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      {target ? <BalancesForm key={target.documentId} target={target} onClose={onClose} onSaved={onSaved} /> : null}
    </Dialog>
  );
}

function BalancesForm({ target, onClose, onSaved }: { target: BalancesTarget; onClose: () => void; onSaved?: (documentId: string) => void }) {
  const { pending, run } = useAction();
  const ids = useId();
  const [endDate, setEndDate] = useState(target.defaultEndDate);
  const [opening, setOpening] = useState("");
  const [ending, setEnding] = useState("");
  const [tried, setTried] = useState(false);

  const openingBad = toCents(opening) === null;
  const endingBad = toCents(ending) === null;
  const dateBad = !/^\d{4}-\d{2}-\d{2}$/.test(endDate);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setTried(true);
    if (openingBad || endingBad || dateBad) return;
    run(() => saveManualBalancesAction({ documentId: target.documentId, statementEndDate: endDate, opening, ending }), {
      onDone: () => {
        onSaved?.(target.documentId);
        onClose();
      },
    });
  }

  return (
    <DialogContent className="sm:max-w-md">
      <form onSubmit={submit} className="grid gap-4" noValidate>
        <DialogHeader>
          <DialogTitle>Enter statement balances</DialogTitle>
          <DialogDescription>
            {target.label}. Key the figures from <span className="font-medium text-foreground">{target.fileName}</span> exactly as printed.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-3">
          <div className="space-y-1.5">
            <Label htmlFor={`${ids}-end`} className="text-xs text-foreground/80">
              Statement end date
            </Label>
            <Input id={`${ids}-end`} type="date" className="num bg-card" value={endDate} onChange={(e) => setEndDate(e.target.value)} aria-invalid={tried && dateBad ? true : undefined} />
            {tried && dateBad ? <p className="text-xs font-medium text-bad">Enter the statement end date.</p> : null}
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${ids}-open`} className="text-xs text-foreground/80">
                Opening balance
              </Label>
              <Input
                id={`${ids}-open`}
                inputMode="decimal"
                autoComplete="off"
                placeholder="0.00"
                className="num bg-card text-right"
                value={opening}
                onChange={(e) => setOpening(e.target.value)}
                aria-invalid={tried && openingBad ? true : undefined}
              />
              {tried && openingBad ? <p className="text-xs font-medium text-bad">Enter an amount, for example 12,345.67.</p> : null}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${ids}-close`} className="text-xs text-foreground/80">
                Ending balance
              </Label>
              <Input
                id={`${ids}-close`}
                inputMode="decimal"
                autoComplete="off"
                placeholder="0.00"
                className="num bg-card text-right"
                value={ending}
                onChange={(e) => setEnding(e.target.value)}
                aria-invalid={tried && endingBad ? true : undefined}
              />
              {tried && endingBad ? <p className="text-xs font-medium text-bad">Enter an amount, for example 12,345.67.</p> : null}
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            {target.isCard
              ? "For a card, enter the amount owed as a positive number, as the statement prints it. It is stored as a negative balance. "
              : "A negative balance can be entered with a minus sign or in parentheses. "}
            The balances are saved as entered. When statement lines are on file the foot check runs against them, and nothing is adjusted if it does not foot.
          </p>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button type="submit" disabled={pending}>
            {pending ? "Saving..." : "Save balances"}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
