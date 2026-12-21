"use client";

import { CircleAlert, Play, ShieldCheck, Undo2 } from "lucide-react";
import { useId, useState } from "react";
import { toast } from "sonner";

import { Callout } from "@/components/app/pill";
import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { ReconStatus } from "@/lib/db/types";
import { formatUsd, toCents } from "@/lib/format";

import { setReconStatusAction } from "./actions";
import { CopyButton } from "./copy-button";
import { Steps } from "./status";

const STEP_INDEX: Record<ReconStatus, number> = { not_ready: -1, ready: 0, in_progress: 1, verified: 2 };

export interface ReconControlsProps {
  accountPeriodId: string;
  /** "MV Music Business Card ...2055", for button names. */
  label: string;
  status: ReconStatus;
  /** Whether the account may be reconciled yet, and what stands in the way when it may not. */
  ready: boolean;
  reasons: string[];
  /** The Reconciliation Execution Card as a Claude for Chrome prompt. Null until the account is Ready. */
  prompt: string | null;
  note: string | null;
  /** True when the note records a Difference other than $0.00 that the CPA typed. */
  noteIsDifference: boolean;
}

/**
 * The CPA's controls on a Reconciliation Execution Card: Ready, In Progress,
 * Verified in QBO. Each step is one explicit click. Verifying needs the
 * Difference typed exactly as the QBO Reconcile screen shows it, and only
 * $0.00 with no adjustment verifies.
 */
export function ReconControls({ accountPeriodId, label, status, ready, reasons, prompt, note, noteIsDifference }: ReconControlsProps) {
  const { pending, run } = useAction();
  const [difference, setDifference] = useState("");
  const [noAdjustment, setNoAdjustment] = useState(false);
  const [newNote, setNewNote] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [fileKey, setFileKey] = useState(0);
  const ids = { difference: useId(), adjustment: useId(), note: useId(), file: useId() };

  const typedCents = difference.trim() ? toCents(difference) : null;
  const typedZero = typedCents === 0;
  const canSubmit = typedCents !== null && (!typedZero || noAdjustment);

  function move(next: ReconStatus) {
    const form = new FormData();
    form.set("accountPeriodId", accountPeriodId);
    form.set("status", next);
    run(() => setReconStatusAction(form), {
      silent: true,
      onDone: (data) => {
        if (data) toast.success(data.message);
      },
    });
  }

  function submitDifference() {
    const form = new FormData();
    form.set("accountPeriodId", accountPeriodId);
    form.set("status", "verified");
    form.set("difference", difference);
    if (noAdjustment) form.set("noAdjustment", "yes");
    if (newNote.trim()) form.set("note", newNote);
    if (file) form.set("screenshot", file);
    run(() => setReconStatusAction(form), {
      silent: true,
      onDone: (data) => {
        if (!data) return;
        if (data.verified) toast.success(data.message);
        else toast.error(data.message);
        setDifference("");
        setNoAdjustment(false);
        setNewNote("");
        setFile(null);
        setFileKey((k) => k + 1);
      },
    });
  }

  const blocked = status !== "verified" && !ready;

  return (
    <div className="space-y-3" data-recon-controls={accountPeriodId}>
      <Steps steps={["Ready", "In Progress", "Verified in QBO"]} current={STEP_INDEX[status]} />

      {blocked ? (
        <div className="rounded-lg border border-border bg-muted/40 p-3 text-[13px]">
          <div className="font-semibold">{status === "not_ready" ? "Not ready to reconcile yet" : "No longer ready to reconcile"}</div>
          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
            {reasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {status !== "verified" && note ? (
        noteIsDifference ? (
          <Callout tone="bad" icon={<CircleAlert />} title="Not verified">
            {note}
          </Callout>
        ) : (
          <p className="text-[13px] text-muted-foreground">Note: {note}</p>
        )
      ) : null}

      {status !== "verified" && (ready || status !== "not_ready") ? (
        <div className="flex flex-wrap items-center gap-2">
          {status === "not_ready" && ready ? (
            <Button type="button" size="sm" disabled={pending} onClick={() => move("ready")} aria-label={`Mark ${label} Ready to reconcile`}>
              <ShieldCheck />
              Mark Ready
            </Button>
          ) : null}
          {status === "ready" ? (
            <Button type="button" size="sm" disabled={pending || !ready} onClick={() => move("in_progress")} aria-label={`Mark ${label} In Progress`}>
              <Play />
              Mark In Progress
            </Button>
          ) : null}
          {prompt ? (
            <CopyButton
              text={prompt}
              size="sm"
              variant={status === "ready" ? "outline" : "default"}
              copiedToast="Reconciliation prompt copied. Paste it into Claude for Chrome with the QBO company open."
              data-copy-recon-prompt={accountPeriodId}
            >
              Copy reconciliation prompt
            </CopyButton>
          ) : null}
          {status === "ready" || status === "in_progress" ? (
            <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => move("not_ready")}>
              <Undo2 />
              Set back to Not Ready
            </Button>
          ) : null}
        </div>
      ) : null}

      {status === "in_progress" && ready ? (
        <div className="space-y-3 rounded-lg border border-border p-3">
          <div>
            <div className="text-[13px] font-semibold">Record what QBO showed</div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Type the Difference from the QBO Reconcile screen. Only exactly $0.00 with no adjustment entry verifies. Any other figure is
              recorded and the reconciliation stays In Progress.
            </p>
          </div>
          <div className="grid gap-3 sm:grid-cols-[150px_minmax(0,1fr)]">
            <div className="space-y-1">
              <Label htmlFor={ids.difference} className="text-xs">
                Difference shown in QBO
              </Label>
              <Input
                id={ids.difference}
                inputMode="decimal"
                autoComplete="off"
                placeholder="0.00"
                value={difference}
                onChange={(e) => setDifference(e.target.value)}
                className="num h-8"
                data-recon-difference
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={ids.file} className="text-xs">
                Screenshot of the Reconcile screen (optional)
              </Label>
              <Input
                key={fileKey}
                id={ids.file}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif,application/pdf"
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                className="h-8 text-xs"
              />
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor={ids.note} className="text-xs">
              Note (optional)
            </Label>
            <Textarea
              id={ids.note}
              rows={2}
              value={newNote}
              onChange={(e) => setNewNote(e.target.value)}
              placeholder="Anything worth keeping with this reconciliation"
              className="min-h-0 text-[13px]"
            />
          </div>
          {typedZero ? (
            <div className="flex items-start gap-2">
              <Checkbox
                id={ids.adjustment}
                checked={noAdjustment}
                onCheckedChange={(v) => setNoAdjustment(v === true)}
                className="mt-0.5"
                data-recon-no-adjustment
              />
              <Label htmlFor={ids.adjustment} className="text-[13px] leading-snug font-normal">
                QBO finished with no adjustment entry. I did not use &quot;Finish now&quot; with a difference.
              </Label>
            </div>
          ) : null}
          {typedCents !== null && !typedZero ? (
            <p className="text-[13px] font-medium text-bad">
              {formatUsd(typedCents)} is not $0.00, so this will not verify. The figure is recorded as a note and the reconciliation stays In
              Progress. Find the cause. Do not plug it.
            </p>
          ) : null}
          <Button type="button" size="sm" disabled={pending || !canSubmit} onClick={submitDifference} data-recon-submit>
            <ShieldCheck />
            {typedCents !== null && !typedZero ? "Record this Difference" : "Mark Verified in QBO"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
