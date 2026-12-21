import { Check, ChevronRight } from "lucide-react";

import { Pill, type Tone } from "@/components/app/pill";
import type { ActionItemStatus, BatchStatus, ReconStatus } from "@/lib/db/types";
import { BATCH_STATUS_LABEL, itemStatusLabel, RECON_STATUS_LABEL } from "@/lib/engine/chrome";
import { cn } from "@/lib/utils";

/**
 * Status pills for the runner. Work that Claude for Chrome still has to do is
 * indigo, a batch or reconciliation verified in QBO is emerald, a failure is
 * coral. Safe to render from server and client components.
 */

const BATCH_TONE: Record<BatchStatus, Tone> = {
  draft: "ai",
  approved: "ai",
  in_progress: "ai",
  verified: "ok",
  failed: "bad",
};

export function BatchStatusPill({ status, className }: { status: BatchStatus; className?: string }) {
  return (
    <Pill
      tone={BATCH_TONE[status]}
      dot={status === "approved" || status === "verified" || status === "failed"}
      solid={status === "in_progress"}
      className={cn(status === "draft" && "border-dashed", className)}
      data-batch-status={status}
    >
      {BATCH_STATUS_LABEL[status]}
    </Pill>
  );
}

const RECON_TONE: Record<ReconStatus, Tone> = { not_ready: "idle", ready: "ai", in_progress: "ai", verified: "ok" };

export function ReconStatusPill({ status, className }: { status: ReconStatus; className?: string }) {
  return (
    <Pill
      tone={RECON_TONE[status]}
      dot={status === "ready" || status === "verified"}
      solid={status === "in_progress"}
      className={className}
      data-recon-status={status}
    >
      {RECON_STATUS_LABEL[status]}
    </Pill>
  );
}

/** One line's result. A line that was looked for and not found is a failure, a line not attempted is a warning. */
export function ItemStatusPill({ status, note }: { status: ActionItemStatus; note?: string | null }) {
  const label = itemStatusLabel(status, note);
  const tone: Tone = status === "done" ? "ok" : status === "pending" ? "idle" : label === "Skipped" ? "warn" : "bad";
  return (
    <Pill tone={tone} dot={status === "done"} data-item-status={status}>
      {label}
    </Pill>
  );
}

/**
 * Ready, In Progress, Verified in QBO: where a batch or a reconciliation stands.
 * `current` is the index of the step it is on, or -1 before the first step.
 */
export function Steps({ steps, current, className }: { steps: string[]; current: number; className?: string }) {
  return (
    <ol className={cn("flex flex-wrap items-center gap-1 text-[11px] font-semibold", className)} aria-label="Progress">
      {steps.map((label, i) => {
        const done = i < current;
        const active = i === current;
        const last = i === steps.length - 1;
        return (
          <li key={label} className="flex items-center gap-1" aria-current={active ? "step" : undefined}>
            <span
              className={cn(
                "inline-flex h-5.5 items-center gap-1 rounded-full border px-2 leading-none whitespace-nowrap",
                active && last && "border-ok-line bg-ok-soft text-ok",
                active && !last && "border-transparent bg-ai text-white dark:text-slate-950",
                done && "border-ai-line bg-ai-soft text-ai",
                !active && !done && "border-border bg-transparent text-muted-foreground",
              )}
            >
              {done || (active && last) ? <Check className="size-3" /> : null}
              {label}
            </span>
            {!last ? <ChevronRight className="size-3 text-muted-foreground" aria-hidden /> : null}
          </li>
        );
      })}
    </ol>
  );
}
