"use client";

import { Layers } from "lucide-react";

import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";

import { createBatchesAction } from "./actions";

/** Groups one account's approved lines into draft batches. Nothing is released until each draft is approved. */
export function CreateBatchesButton({ accountId, period, label }: { accountId: string; period: string; label: string }) {
  const { pending, run } = useAction();
  return (
    <Button
      type="button"
      size="sm"
      disabled={pending}
      onClick={() => run(() => createBatchesAction(accountId, period))}
      aria-label={`Create batches for ${label}`}
      data-create-batches={accountId}
    >
      <Layers />
      {pending ? "Creating..." : "Create batches"}
    </Button>
  );
}
