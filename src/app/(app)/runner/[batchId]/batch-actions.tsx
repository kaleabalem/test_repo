"use client";

import { ChevronDown, Download, Play, ShieldCheck, Trash2, TriangleAlert } from "lucide-react";
import { useRouter } from "next/navigation";
import { useId, useState } from "react";

import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { BatchStatus } from "@/lib/db/types";
import { cn } from "@/lib/utils";

import { approveBatchAction, discardDraftBatchAction, failBatchAction, startBatchAction } from "../actions";
import { CopyButton } from "../copy-button";
import { Steps } from "../status";

const STEP_INDEX: Record<BatchStatus, number> = { draft: -1, approved: 0, in_progress: 1, verified: 2, failed: -1 };

/**
 * The CPA's controls on one batch. Approving is what releases the prompt and
 * the JSON export, so both are only passed in once the batch is approved.
 */
export function BatchActions({
  batchId,
  status,
  prompt,
  exportHref,
}: {
  batchId: string;
  status: BatchStatus;
  /** The Claude for Chrome prompt. Null until the batch is approved, and once it is closed. */
  prompt: string | null;
  /** Download link for the batch JSON. Null for a draft or a failed batch. */
  exportHref: string | null;
}) {
  const { pending, run } = useAction();
  const router = useRouter();

  return (
    <div className="card-surface flex flex-wrap items-center justify-between gap-x-4 gap-y-3 p-3" data-batch-actions={batchId}>
      <div className="flex flex-wrap items-center gap-2">
        {status === "draft" ? (
          <>
            <Button type="button" disabled={pending} onClick={() => run(() => approveBatchAction(batchId))} data-approve-batch>
              <ShieldCheck />
              Approve batch
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={pending}
              onClick={() => run(() => discardDraftBatchAction(batchId), { onDone: () => router.replace("/runner") })}
              data-discard-batch
            >
              <Trash2 />
              Discard draft
            </Button>
          </>
        ) : null}
        {prompt ? (
          <CopyButton
            text={prompt}
            copiedToast="Prompt copied. Paste it into Claude for Chrome with the QBO company open."
            data-copy-prompt
          >
            Copy Claude for Chrome Prompt
          </CopyButton>
        ) : null}
        {exportHref ? (
          <Button asChild variant="outline" className="bg-card">
            <a href={exportHref} download data-export-json>
              <Download />
              Export Batch JSON
            </a>
          </Button>
        ) : null}
        {status === "approved" ? (
          <Button
            type="button"
            variant="outline"
            className="bg-card"
            disabled={pending}
            onClick={() => run(() => startBatchAction(batchId))}
            data-start-batch
          >
            <Play />
            Mark In Progress
          </Button>
        ) : null}
        {status === "in_progress" ? (
          <Button asChild variant="outline" className="bg-card">
            <a href="#verify">
              <ShieldCheck />
              Verify below
            </a>
          </Button>
        ) : null}
      </div>
      {status !== "failed" ? <Steps steps={["Ready", "In Progress", "Verified in QBO"]} current={STEP_INDEX[status]} /> : null}
    </div>
  );
}

/** The exact prompt, shown on request so the CPA can read what Claude for Chrome will be told. */
export function PromptBlock({ prompt }: { prompt: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="card-surface overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        <CollapsibleTrigger className="group flex min-w-0 items-center gap-2 rounded-md text-left text-sm font-semibold outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
          <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open ? "" : "-rotate-90")} />
          Claude for Chrome prompt
          <span className="text-xs font-normal text-muted-foreground">{open ? "Hide" : "Show the full text"}</span>
        </CollapsibleTrigger>
        <CopyButton text={prompt} size="sm" variant="outline" copiedToast="Prompt copied.">
          Copy
        </CopyButton>
      </div>
      <CollapsibleContent>
        <pre
          className="scroll-thin max-h-[560px] overflow-auto border-t border-border bg-muted/40 px-4 py-3 font-mono text-[12px] leading-relaxed whitespace-pre-wrap text-foreground"
          data-chrome-prompt
        >
          {prompt}
        </pre>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Close a batch that did not go through. Lines already done stay posted, the rest go back to Approved. */
export function FailBatch({ batchId }: { batchId: string }) {
  const { pending, run } = useAction();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const id = useId();

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="card-surface overflow-hidden">
      <CollapsibleTrigger className="flex w-full items-center gap-2 px-4 py-3 text-left text-sm font-semibold outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
        <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open ? "" : "-rotate-90")} />
        The run stopped and cannot be finished
        <span className="text-xs font-normal text-muted-foreground">Mark this batch Failed</span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="space-y-3 border-t border-border px-4 py-3">
          <p className="text-[13px] text-muted-foreground">
            Use this when Claude for Chrome stopped on a mismatch or a missing line and the batch should not be run again as it is. Lines
            the run report marked done stay posted. Every other line goes back to Approved so it can join a new batch once the cause is
            sorted out.
          </p>
          <div className="space-y-1">
            <Label htmlFor={id} className="text-xs">
              What went wrong
            </Label>
            <Textarea
              id={id}
              rows={2}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="For example: line 3 shows a different amount in QBO"
              className="min-h-0 text-[13px]"
              data-fail-note
            />
          </div>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            disabled={pending || !note.trim()}
            onClick={() => run(() => failBatchAction(batchId, note))}
            data-fail-batch
          >
            <TriangleAlert />
            Mark Failed
          </Button>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
