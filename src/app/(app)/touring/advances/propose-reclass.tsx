"use client";

import { useState } from "react";

import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";

import { NativeSelect } from "../_components/form-bits";
import { proposeAdvanceReclassAction } from "./actions";

/**
 * The CPA picks the liability account and proposes the reclass. The proposal
 * goes to Proposed Adjustments. Nothing is posted from here.
 */
export function ProposeReclass({
  txnId,
  rowRef,
  options,
  missingFromCoa,
}: {
  txnId: string;
  rowRef: string;
  /** Liability accounts of this entity, with the suggested one first. */
  options: string[];
  /** Set when the suggested account is not in the entity's chart of accounts yet. */
  missingFromCoa: string | null;
}) {
  const { pending, run } = useAction();
  const [account, setAccount] = useState(options[0] ?? "");
  return (
    <div className="grid min-w-56 gap-1.5">
      <NativeSelect aria-label={`Liability account for QBO row ${rowRef}`} value={account} onChange={(e) => setAccount(e.target.value)}>
        {options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </NativeSelect>
      {missingFromCoa && account === missingFromCoa ? (
        <p className="text-[11px] leading-snug text-warn">Not in this entity&apos;s chart of accounts yet. It has to be created in QBO before the reclass can be posted.</p>
      ) : null}
      <Button size="sm" disabled={pending || !account} onClick={() => run(() => proposeAdvanceReclassAction(txnId, account))}>
        {pending ? "Proposing..." : "Propose reclass to liability"}
      </Button>
    </div>
  );
}
