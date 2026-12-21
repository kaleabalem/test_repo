"use client";

import { Send } from "lucide-react";

import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";

import { sendDigestAction } from "./actions";

/** The explicit CPA click that sends today's digest to the practice's own address. */
export function SendDigestButton({ disabled }: { disabled: boolean }) {
  const { pending, run } = useAction();
  return (
    <Button type="button" disabled={disabled || pending} onClick={() => run(() => sendDigestAction())}>
      <Send /> {pending ? "Sending..." : "Send digest now"}
    </Button>
  );
}
