"use client";

import { Lock, Save } from "lucide-react";
import { useState } from "react";

import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatMoney, formatUsd, toCents } from "@/lib/format";

import { updateTieoutInputsAction } from "../actions";

/**
 * The two tie-out inputs that do not come from the statement: the date the bank
 * feed had loaded through, and the QBO register balance at the statement end.
 * Saving is audited. It changes no match and no hold, so the page asks for a
 * re-run afterwards.
 */
export function CutoffForm({
  accountPeriodId,
  cutoff,
  qboBalanceCents,
  isCard,
  locked,
  statementEnd,
}: {
  accountPeriodId: string;
  cutoff: string | null;
  qboBalanceCents: number | null;
  isCard: boolean;
  /** Reason the inputs cannot be edited, when they cannot. */
  locked: string | null;
  /** Statement end date, already formatted. */
  statementEnd: string | null;
}) {
  const { pending, run } = useAction();
  const initialBalance = qboBalanceCents === null ? "" : formatMoney(isCard ? Math.abs(qboBalanceCents) : qboBalanceCents);
  const [date, setDate] = useState(cutoff ?? "");
  const [balance, setBalance] = useState(initialBalance);

  const parsed = balance.trim() === "" ? null : toCents(balance);
  const invalid = balance.trim() !== "" && parsed === null;
  const stored = parsed === null ? null : isCard ? -Math.abs(parsed) : parsed;
  const dirty = date !== (cutoff ?? "") || (balance.trim() === "" ? qboBalanceCents !== null : stored !== qboBalanceCents);

  if (locked) {
    return (
      <div className="flex items-start gap-2 px-4 py-3 text-xs text-muted-foreground">
        <Lock aria-hidden className="mt-0.5 size-3.5 shrink-0" />
        <span>{locked}</span>
      </div>
    );
  }

  return (
    <form
      className="space-y-3 px-4 py-3"
      onSubmit={(e) => {
        e.preventDefault();
        run(() => updateTieoutInputsAction(accountPeriodId, { feedCutoffDate: date, qboBalance: balance }));
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="feed-cutoff" className="text-xs">
            Feed cutoff date
          </Label>
          <Input id="feed-cutoff" type="date" value={date} onChange={(e) => setDate(e.target.value)} className="num" />
          <p className="text-[11px] text-muted-foreground">
            The last date the bank feed had loaded into QBO when the export was taken. Statement lines after it are expected in For Review.
          </p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="qbo-balance" className="text-xs">
            {isCard ? "QBO balance owed" : "QBO balance"}
            {statementEnd ? <span className="font-normal text-muted-foreground">as of {statementEnd}</span> : null}
          </Label>
          <Input
            id="qbo-balance"
            inputMode="decimal"
            value={balance}
            onChange={(e) => setBalance(e.target.value)}
            aria-invalid={invalid}
            placeholder="0.00"
            className="num text-right"
          />
          <p className="text-[11px] text-muted-foreground">
            {invalid
              ? "That is not a dollar amount."
              : isCard
                ? `Enter what is owed, as the QBO register shows it. It is stored as a negative balance${stored !== null ? `: ${formatUsd(stored)}` : ""}.`
                : "The register balance in QBO at the statement end date. Negative amounts go in parentheses."}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" variant="outline" disabled={pending || !dirty || invalid}>
          <Save data-icon="inline-start" />
          {pending ? "Saving..." : "Save"}
        </Button>
        <span className="text-[11px] text-muted-foreground">Recorded in the audit log. No match or hold is changed until the tie-out is run again.</span>
      </div>
    </form>
  );
}
