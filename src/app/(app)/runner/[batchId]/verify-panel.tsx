"use client";

import { ChevronDown, CircleAlert, CircleCheck, ClipboardCheck, Hand, ShieldCheck } from "lucide-react";
import { useId, useState } from "react";

import { Callout, Pill, type Tone } from "@/components/app/pill";
import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { VerifiedLine } from "@/lib/engine/chrome";
import { formatUsd, plural } from "@/lib/format";
import { cn } from "@/lib/utils";

import { applyRunReportAction, verifyBatchAction } from "../actions";
import type { RunReportOutcome } from "../types";

export interface VerifyLine {
  id: string;
  seq: number;
  /** Date and amount as QBO shows them. */
  date: string;
  amount: string;
  description: string;
  category: string;
}

const REPORT_STATUS: Record<VerifiedLine["reportStatus"], { label: string; tone: Tone }> = {
  done: { label: "Done", tone: "ok" },
  not_found: { label: "Not found", tone: "bad" },
  mismatch: { label: "Mismatch", tone: "bad" },
  skipped: { label: "Skipped", tone: "warn" },
  missing: { label: "Not in report", tone: "bad" },
};

const FILE_TYPES = "image/png,image/jpeg,image/webp,image/gif,application/pdf";

/** One echoed figure next to its control total: emerald when they are equal, coral when they are not. */
function Compare({ label, reported, control, equal, name }: { label: string; reported: string; control: string; equal: boolean; name: string }) {
  return (
    <div
      className={cn("rounded-lg border p-3", equal ? "border-ok-line bg-ok-soft" : "border-bad-line bg-bad-soft")}
      data-compare={name}
      data-equal={equal ? "true" : "false"}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground/70">{label}</span>
        <span className={cn("flex items-center gap-1 text-[11px] font-semibold", equal ? "text-ok" : "text-bad")}>
          {equal ? <CircleCheck className="size-3.5" /> : <CircleAlert className="size-3.5" />}
          {equal ? "Equal" : "Not equal"}
        </span>
      </div>
      <dl className="mt-2 grid grid-cols-2 gap-2 text-[13px]">
        <div>
          <dt className="text-xs text-foreground/60">Run report</dt>
          <dd className={cn("num text-base font-semibold", equal ? "text-ok" : "text-bad")}>{reported}</dd>
        </div>
        <div>
          <dt className="text-xs text-foreground/60">Control total</dt>
          <dd className="num text-base font-semibold">{control}</dd>
        </div>
      </dl>
    </div>
  );
}

/**
 * Paste-back verification. The CPA pastes the run report Claude for Chrome
 * ended with, the server parses it and compares it with the control totals,
 * and "Mark Verified in QBO" is offered only when everything agrees. The server
 * checks the same report again when the button is pressed.
 *
 * A manual path sits below it for the case where there is no usable report.
 */
export function VerifyPanel({ batchId, controlCount, controlSumCents, lines }: { batchId: string; controlCount: number; controlSumCents: number; lines: VerifyLine[] }) {
  const { pending, run } = useAction();
  const ids = { report: useId(), note: useId(), file: useId(), manualNote: useId(), manualFile: useId(), confirm: useId() };

  // ---- run report
  const [report, setReport] = useState("");
  const [checked, setChecked] = useState<{ text: string; outcome: RunReportOutcome } | null>(null);
  const [note, setNote] = useState("");
  const [file, setFile] = useState<File | null>(null);

  const fresh = checked !== null && checked.text === report;
  const outcome = fresh ? checked.outcome : null;
  const v = outcome?.verification ?? null;
  const canVerify = Boolean(v?.canVerify);
  const lineBySeq = new Map(lines.map((l) => [l.seq, l]));

  function checkReport() {
    const text = report;
    run(() => applyRunReportAction(batchId, text), {
      silent: true,
      onDone: (data) => {
        if (data) setChecked({ text, outcome: data });
      },
    });
  }

  function verifyFromReport() {
    const form = new FormData();
    form.set("batchId", batchId);
    form.set("method", "report");
    form.set("report", report);
    if (note.trim()) form.set("note", note);
    if (file) form.set("screenshot", file);
    run(() => verifyBatchAction(form));
  }

  // ---- manual
  const [manualOpen, setManualOpen] = useState(false);
  const [ticked, setTicked] = useState<Set<string>>(() => new Set());
  const [confirmed, setConfirmed] = useState(false);
  const [manualNote, setManualNote] = useState("");
  const [manualFile, setManualFile] = useState<File | null>(null);
  const allTicked = lines.length > 0 && lines.every((l) => ticked.has(l.id));
  const manualReady = allTicked && confirmed && (manualNote.trim().length > 0 || manualFile !== null);

  function tick(id: string, on: boolean) {
    setTicked((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function verifyManually() {
    const form = new FormData();
    form.set("batchId", batchId);
    form.set("method", "manual");
    form.set("itemIds", JSON.stringify([...ticked]));
    if (confirmed) form.set("confirmed", "yes");
    if (manualNote.trim()) form.set("note", manualNote);
    if (manualFile) form.set("screenshot", manualFile);
    run(() => verifyBatchAction(form));
  }

  return (
    <div className="space-y-4" id="verify">
      <section className="card-surface overflow-hidden" data-verify-panel={batchId}>
        <header className="border-b border-border px-4 py-3">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <ClipboardCheck className="size-4 text-ai" aria-hidden />
            Paste-back verification
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Claude for Chrome ends its run with a ZEMA RUN REPORT. Paste the whole reply here. The count and the sum it echoes are
            compared with this batch&apos;s control totals: <span className="num text-foreground">{plural(controlCount, "line")}</span>,{" "}
            <span className="num text-foreground">{formatUsd(controlSumCents)}</span>.
          </p>
        </header>

        <div className="space-y-4 p-4">
          <div className="space-y-1.5">
            <Label htmlFor={ids.report} className="text-[13px]">
              Paste Claude for Chrome&apos;s run report
            </Label>
            <Textarea
              id={ids.report}
              rows={8}
              value={report}
              onChange={(e) => setReport(e.target.value)}
              spellCheck={false}
              placeholder={"ZEMA RUN REPORT\nbatch: ...\nlines_done: ...\nsum_done: ...\n1 | done\n2 | done\nEND REPORT"}
              className="font-mono text-[12.5px] leading-relaxed"
              data-run-report
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" className="bg-card" disabled={pending || !report.trim()} onClick={checkReport} data-check-report>
              <ClipboardCheck />
              {pending ? "Checking..." : "Check run report"}
            </Button>
            {checked !== null && !fresh ? <span className="text-[13px] text-warn">The text changed. Check it again.</span> : null}
          </div>

          {v && outcome ? (
            <div className="space-y-3" data-verify-result data-can-verify={canVerify ? "true" : "false"}>
              <div className="grid gap-3 md:grid-cols-3">
                <Compare
                  name="count"
                  label="Lines done"
                  reported={v.reportedCount === null ? "Not stated" : String(v.reportedCount)}
                  control={String(v.controlCount)}
                  equal={v.countMatches}
                />
                <Compare
                  name="sum"
                  label="Sum done"
                  reported={v.reportedSumCents === null ? "Not stated" : formatUsd(v.reportedSumCents)}
                  control={formatUsd(v.controlSumCents)}
                  equal={v.sumMatches}
                />
                <Compare
                  name="batch"
                  label="Batch id"
                  reported={v.batchIdMatches ? "This batch" : "Not this batch"}
                  control="This batch"
                  equal={v.batchIdMatches}
                />
              </div>

              <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border text-[13px]">
                {v.lines.map((l) => {
                  const line = lineBySeq.get(l.seq);
                  const s = REPORT_STATUS[l.reportStatus];
                  return (
                    <li
                      key={l.itemId}
                      className="grid grid-cols-[2rem_6.5rem_minmax(0,1fr)] items-baseline gap-x-2 gap-y-0.5 px-3 py-2"
                      data-report-line={l.seq}
                      data-report-status={l.reportStatus}
                    >
                      <span className="num text-muted-foreground">{l.seq}</span>
                      <span>
                        <Pill tone={s.tone} dot={l.reportStatus === "done"}>
                          {s.label}
                        </Pill>
                      </span>
                      <span className="min-w-0">
                        <span className="block truncate">
                          {line ? (
                            <>
                              <span className="num">{line.date}</span> <span className="num">{line.amount}</span> {line.description}
                            </>
                          ) : (
                            "Line"
                          )}
                        </span>
                        {l.reportStatus !== "done" && l.note ? <span className="block text-xs text-bad">{l.note}</span> : null}
                        {l.reportStatus === "done" && l.note ? <span className="block text-xs text-muted-foreground">{l.note}</span> : null}
                      </span>
                    </li>
                  );
                })}
              </ul>

              {canVerify ? (
                <Callout tone="ok" icon={<CircleCheck />} title="Everything agrees">
                  {v.doneCount} of {v.controlCount} lines done, and the reported sum equals the control total of{" "}
                  <span className="num">{formatUsd(v.controlSumCents)}</span>. You can mark this batch Verified in QBO.
                </Callout>
              ) : (
                <Callout tone="bad" icon={<CircleAlert />} title="This report does not agree with the batch, so it cannot be verified">
                  <ul className="mt-1 list-disc space-y-0.5 pl-4" data-verify-problems>
                    {v.problems.map((p) => (
                      <li key={p}>{p}</li>
                    ))}
                  </ul>
                  <p className="mt-2 text-xs">
                    {outcome.stored
                      ? "What the report says about each line has been recorded on the batch."
                      : "Nothing was recorded from this text."}
                  </p>
                </Callout>
              )}
            </div>
          ) : null}

          <div className="grid gap-3 border-t border-border pt-4 md:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={ids.note} className="text-xs">
                Note (optional)
              </Label>
              <Textarea
                id={ids.note}
                rows={2}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Anything worth keeping with this verification"
                className="min-h-0 text-[13px]"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={ids.file} className="text-xs">
                Screenshot (optional)
              </Label>
              <Input
                id={ids.file}
                type="file"
                accept={FILE_TYPES}
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                className="h-8 text-xs"
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button type="button" disabled={pending || !canVerify} onClick={verifyFromReport} data-verify-report>
              <ShieldCheck />
              Mark Verified in QBO
            </Button>
            {!canVerify ? (
              <span className="text-[13px] text-muted-foreground">
                Enabled when a checked run report marks every line done and its count and sum equal the control totals.
              </span>
            ) : null}
          </div>
        </div>
      </section>

      <Collapsible open={manualOpen} onOpenChange={setManualOpen} className="card-surface overflow-hidden" data-manual-verify>
        <CollapsibleTrigger className="flex w-full flex-wrap items-center gap-2 px-4 py-3 text-left text-sm font-semibold outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
          <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground transition-transform", manualOpen ? "" : "-rotate-90")} />
          Manual verification
          <Pill tone="warn">No run report</Pill>
          <span className="text-xs font-normal text-muted-foreground">Tick each line you checked in QBO yourself</span>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="space-y-4 border-t border-border p-4">
            <Callout tone="warn" icon={<Hand />} title="This is a manual verification">
              Use it only when you opened QBO and looked at every line of this batch yourself. It is written to the audit log as a manual
              check by you, not as a matched run report, and it needs a note or a screenshot as its record.
            </Callout>

            <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border text-[13px]">
              {lines.map((l) => {
                const boxId = `${ids.confirm}-${l.id}`;
                return (
                  <li key={l.id} className="flex items-start gap-3 px-3 py-2">
                    <Checkbox
                      id={boxId}
                      checked={ticked.has(l.id)}
                      onCheckedChange={(on) => tick(l.id, on === true)}
                      className="mt-0.5"
                      data-manual-tick={l.seq}
                    />
                    <Label htmlFor={boxId} className="min-w-0 flex-1 flex-col items-start gap-0.5 text-[13px] leading-snug font-normal">
                      <span>
                        <span className="num text-muted-foreground">{l.seq}.</span> <span className="num">{l.date}</span>{" "}
                        <span className="num">{l.amount}</span> {l.description}
                      </span>
                      <span className="text-xs text-muted-foreground">Categorized as {l.category}, memo pasted, amount and date unchanged</span>
                    </Label>
                  </li>
                );
              })}
            </ul>

            <div className="grid gap-3 md:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={ids.manualNote} className="text-xs">
                  Note
                </Label>
                <Textarea
                  id={ids.manualNote}
                  rows={2}
                  value={manualNote}
                  onChange={(e) => setManualNote(e.target.value)}
                  placeholder="How you checked, and why there is no run report"
                  className="min-h-0 text-[13px]"
                  data-manual-note
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor={ids.manualFile} className="text-xs">
                  Screenshot
                </Label>
                <Input
                  id={ids.manualFile}
                  type="file"
                  accept={FILE_TYPES}
                  onChange={(e) => setManualFile(e.target.files?.[0] ?? null)}
                  className="h-8 text-xs"
                />
                <p className="text-xs text-muted-foreground">A note or a screenshot is required.</p>
              </div>
            </div>

            <div className="flex items-start gap-2">
              <Checkbox id={ids.confirm} checked={confirmed} onCheckedChange={(on) => setConfirmed(on === true)} className="mt-0.5" data-manual-confirm />
              <Label htmlFor={ids.confirm} className="text-[13px] leading-snug font-normal">
                {lines.length === 1 ? "I checked this line in QBO myself." : `I checked each of these ${lines.length} lines in QBO myself.`}
              </Label>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <Button type="button" variant="outline" className="bg-card" disabled={pending || !manualReady} onClick={verifyManually} data-verify-manual>
                <ShieldCheck />
                Mark Verified in QBO (manual check)
              </Button>
              {!manualReady ? (
                <span className="text-[13px] text-muted-foreground">
                  {allTicked ? "Add a note or a screenshot and confirm." : `${ticked.size} of ${lines.length} lines ticked.`}
                </span>
              ) : null}
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
