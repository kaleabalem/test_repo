"use client";

import { RotateCcw, Sparkles } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { Money } from "@/components/app/money";
import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { formatUsd, plural } from "@/lib/format";

import { askForLeadsAction, retryClassifyAction, startClassifyAction, stepClassifyAction } from "../actions";
import type { JobView, LeadsView } from "../model";
import { CiteChip } from "../workspace-context";

const NO_KEY = "Add ANTHROPIC_API_KEY to enable";
const AI_BUTTON = "bg-ai text-white hover:bg-ai/85 dark:text-slate-950";

/**
 * "Ask Claude for leads": shown only while an unexplained amount exists. The
 * answer is a list of places to look, each citing rows on this page. It cannot
 * change the amount, a match or a hold.
 */
export function LeadsPanel({
  accountPeriodId,
  llm,
  unexplainedCents,
  refKeys,
}: {
  accountPeriodId: string;
  llm: boolean;
  unexplainedCents: number;
  /** Citation label to the row it points at, so a lead's refs can jump to the row. */
  refKeys: Record<string, string>;
}) {
  const { pending, run } = useAction();
  const [result, setResult] = useState<LeadsView | null>(null);

  return (
    <div className="rounded-lg border border-ai-line bg-ai-soft p-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-ai">
            <Sparkles aria-hidden className="size-4" />
            Leads from Claude
          </div>
          <p className="mt-0.5 text-xs text-foreground/80">
            Claude reads the waterfall, the unmatched and mismatched rows and the alerts, then suggests where to look. It never changes the amount.
          </p>
        </div>
        <div className="flex flex-col items-start gap-1 sm:items-end">
          <Button
            size="sm"
            className={AI_BUTTON}
            disabled={!llm || pending}
            title={llm ? undefined : NO_KEY}
            onClick={() => run(() => askForLeadsAction(accountPeriodId), { silent: true, onDone: (data) => setResult(data ?? null) })}
          >
            <Sparkles data-icon="inline-start" />
            {pending ? "Asking Claude..." : result ? "Ask again" : "Ask Claude for leads"}
          </Button>
          {!llm ? <span className="text-[11px] text-muted-foreground">{NO_KEY}</span> : null}
        </div>
      </div>

      {result ? (
        <div className="mt-3 border-t border-ai-line pt-3">
          <h3 className="text-sm font-semibold">Leads to check, not conclusions</h3>
          {result.unexplained_cents !== unexplainedCents ? (
            <p className="mt-1 text-xs text-warn">
              These were asked about {formatUsd(result.unexplained_cents)}. The unexplained amount is now {formatUsd(unexplainedCents)}: ask again.
            </p>
          ) : null}
          {result.leads.length === 0 ? (
            <p className="mt-1 text-sm text-foreground/80">
              Claude found no lead that rests on the rows on this page.{result.cannot_tell ? ` ${result.cannot_tell}` : ""}
            </p>
          ) : (
            <ol className="mt-2 space-y-2.5">
              {result.leads.map((lead, i) => (
                <li key={`${i}-${lead.title}`} className="rounded-md border border-ai-line bg-card p-2.5">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <div className="text-sm font-semibold">
                      <span className="num mr-1.5 text-muted-foreground">{i + 1}.</span>
                      {lead.title}
                    </div>
                    {lead.would_explain_cents !== null ? (
                      <span className="text-xs text-muted-foreground">
                        Could account for <Money cents={lead.would_explain_cents} symbol className="font-semibold text-foreground" />
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-1 text-[13px] text-foreground/80">{lead.reasoning}</p>
                  <p className="mt-1.5 text-[13px]">
                    <span className="font-semibold">Check:</span> {lead.check}
                  </p>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    <span className="text-xs text-muted-foreground">Cites</span>
                    {lead.refs.map((ref) => (
                      <CiteChip key={ref} label={ref} rowKey={refKeys[ref] ?? null} />
                    ))}
                  </div>
                </li>
              ))}
            </ol>
          )}
          {result.leads.length > 0 && result.cannot_tell ? <p className="mt-2 text-xs text-muted-foreground">{result.cannot_tell}</p> : null}
          <p className="mt-2 text-[11px] text-muted-foreground">
            From {result.model}. A lead is a place to look. The unexplained amount stays until the cause is fixed at the source.
          </p>
        </div>
      ) : null}
    </div>
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * "Improve hold suggestions with Claude": starts the resumable classification
 * job for this account and month, then steps it until it is done, showing
 * progress. A failure keeps the progress made and offers Retry.
 */
export function HoldSuggestionsPanel({
  accountPeriodId,
  llm,
  eligible,
  job: initialJob,
}: {
  accountPeriodId: string;
  llm: boolean;
  /** Open holds Claude has not reviewed yet. */
  eligible: number;
  /** The latest job on file for this account and month, if any. */
  job: JobView | null;
}) {
  const router = useRouter();
  const { pending, run } = useAction();
  const [job, setJob] = useState<JobView | null>(initialJob);
  const [stepping, setStepping] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  async function drive(jobId: string) {
    setStepping(true);
    try {
      for (;;) {
        const res = await stepClassifyAction(jobId);
        if (!alive.current) return;
        if (!res.ok) {
          toast.error(res.error);
          setJob((j) => (j ? { ...j, status: "failed", error: res.error } : j));
          return;
        }
        const next = res.data;
        if (!next) return;
        setJob(next);
        if (next.status === "done") {
          toast.success(`Claude reviewed ${plural(next.total, "open hold")}. Suggestions are updated. Nothing was approved or posted.`);
          router.refresh();
          return;
        }
        if (next.status === "failed") {
          toast.error(next.error ?? "Claude did not respond. Progress so far is saved.");
          return;
        }
        // Still running after a retryable error: wait a moment before the next batch.
        if (next.error) await sleep(1500);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Something went wrong.";
      toast.error(message);
      if (alive.current) setJob((j) => (j ? { ...j, status: "failed", error: message } : j));
    } finally {
      if (alive.current) setStepping(false);
    }
  }

  const busy = pending || stepping;
  const unfinished = job !== null && (job.status === "queued" || job.status === "running");
  const failed = job !== null && job.status === "failed";
  const pct = job && job.total > 0 ? Math.round((job.done / job.total) * 100) : 0;

  return (
    <div className="space-y-3 px-4 py-3">
      <p className="text-xs text-foreground/80">
        Claude reviews the open holds on this account against the documents in the vault and improves the suggestions it can support. A hold is
        never approved or posted by this.
      </p>

      {job && (busy || unfinished || failed || job.status === "done") ? (
        <div data-testid="classify-progress">
          <div className="mb-1 flex items-baseline justify-between text-xs">
            <span className="text-muted-foreground">
              {job.status === "done" ? "Reviewed" : failed ? "Stopped" : stepping ? "Reviewing holds" : "Paused"}
            </span>
            <span className="num font-medium">
              {job.done} / {job.total}
            </span>
          </div>
          <Progress value={pct} aria-label="Holds reviewed" className="h-1.5 [&_[data-slot=progress-indicator]]:bg-ai" />
          {failed ? <p className="mt-1.5 text-xs text-bad">{job.error ?? "Claude did not respond."} Progress so far is saved.</p> : null}
          {stepping && job.error && !failed ? <p className="mt-1.5 text-xs text-warn">Retrying after: {job.error}</p> : null}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {failed ? (
          <Button
            size="sm"
            variant="outline"
            disabled={!llm || busy}
            onClick={() =>
              run(() => retryClassifyAction(job.id), {
                silent: true,
                onDone: (data) => {
                  if (!data) return;
                  setJob(data);
                  void drive(data.id);
                },
              })
            }
          >
            <RotateCcw data-icon="inline-start" />
            Retry
          </Button>
        ) : unfinished && !busy ? (
          <Button size="sm" className={AI_BUTTON} disabled={!llm} onClick={() => void drive(job.id)}>
            <Sparkles data-icon="inline-start" />
            Resume
          </Button>
        ) : (
          <Button
            size="sm"
            className={AI_BUTTON}
            disabled={!llm || busy || eligible === 0}
            title={!llm ? NO_KEY : eligible === 0 ? "There are no open holds left for Claude to review on this account." : undefined}
            onClick={() =>
              run(() => startClassifyAction(accountPeriodId), {
                silent: true,
                onDone: (data) => {
                  if (!data) return;
                  setJob(data);
                  void drive(data.id);
                },
              })
            }
          >
            <Sparkles data-icon="inline-start" />
            {busy ? "Working..." : "Improve hold suggestions with Claude"}
          </Button>
        )}
        <span className="text-[11px] text-muted-foreground">
          {!llm ? NO_KEY : eligible === 0 && !busy && !unfinished && !failed ? "No open holds left for Claude to review." : `${plural(eligible, "open hold")} to review`}
        </span>
      </div>
    </div>
  );
}
