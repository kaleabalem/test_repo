"use client";

import { Check, CheckCheck, Copy, X } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { useAction } from "@/components/app/use-action";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import type { ProposedAdjustment } from "@/lib/db/types";
import { cn } from "@/lib/utils";

import { approveAdjustmentAction, markAdjustmentPostedAction, rejectAdjustmentAction } from "./actions";

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the selection-based copy below.
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

/** Copies the plain instruction for making the correction in QBO by hand. */
export function CopyCorrectionButton({ text, className }: { text: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className={cn("bg-card", className)}
      title={text}
      onClick={async () => {
        if (await copyToClipboard(text)) {
          setCopied(true);
          toast.success("Correction copied. Follow it in QBO, or paste it into your notes.");
          setTimeout(() => setCopied(false), 2000);
        } else {
          toast.message("Copy this correction by hand", { description: text, duration: 20000 });
        }
      }}
    >
      {copied ? <Check className="text-ok" /> : <Copy />}
      Copy correction for QBO
    </Button>
  );
}

/**
 * The decision buttons of one proposed adjustment. Approve and Reject record the
 * CPA's decision. "Mark as posted in QBO" is only offered once approved, and asks
 * for confirmation because it states that the correction was made by hand.
 */
export function AdjustmentActions({
  id,
  status,
  copyText,
  company,
  className,
}: {
  id: string;
  status: ProposedAdjustment["status"];
  copyText: string;
  company: string;
  className?: string;
}) {
  const { pending, run } = useAction();

  return (
    <div className={cn("flex flex-wrap items-center gap-1.5", className)}>
      {status === "proposed" ? (
        <Button type="button" size="sm" disabled={pending} onClick={() => run(() => approveAdjustmentAction(id))}>
          <Check />
          Approve
        </Button>
      ) : null}

      {status === "approved" ? (
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button type="button" size="sm" disabled={pending}>
              <CheckCheck />
              Mark as posted in QBO
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent className="data-[size=default]:sm:max-w-md">
            <AlertDialogHeader>
              <AlertDialogTitle>Did you make this correction in QBO?</AlertDialogTitle>
              <AlertDialogDescription>
                ZEMA Close does not post anything. Confirm only after you made this correction yourself in {company}. This
                cannot be undone here.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <p className="rounded-lg border border-border bg-muted/50 p-3 text-[13px] leading-relaxed">{copyText}</p>
            <AlertDialogFooter>
              <AlertDialogCancel>Not yet</AlertDialogCancel>
              <AlertDialogAction onClick={() => run(() => markAdjustmentPostedAction(id))}>
                Yes, it is posted in QBO
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}

      {status === "proposed" || status === "approved" ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={pending}
          onClick={() => run(() => rejectAdjustmentAction(id))}
        >
          <X />
          Reject
        </Button>
      ) : null}

      {status !== "rejected" ? <CopyCorrectionButton text={copyText} /> : null}
    </div>
  );
}
