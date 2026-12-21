"use client";

import { CheckCircle2, CircleAlert, Play, RotateCw, Sparkles } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/lib/utils";

/** The part of a job the browser sees. The cursor never leaves the server. */
export interface JobState {
  id: string;
  status: "queued" | "running" | "done" | "failed";
  done: number;
  total: number;
  attempts: number;
  error: string | null;
}

export interface JobDocumentState {
  id: string;
  file_name: string;
  parse_status: string;
  parse_error: string | null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Progress of a PDF extraction job. The server does one time-budgeted step per
 * POST to /api/jobs/<id>, so this component keeps calling until the job is done
 * or failed. Closing the tab only pauses the job: finished page windows are
 * saved and "Resume" carries on from there.
 */
export function JobProgress({
  initial,
  autoStart = false,
  onSettled,
  className,
}: {
  initial: JobState;
  /** Start stepping as soon as the component mounts. Used right after an upload. */
  autoStart?: boolean;
  onSettled?: (job: JobState, document: JobDocumentState | null) => void;
  className?: string;
}) {
  const router = useRouter();
  const [job, setJob] = useState<JobState>(initial);
  const [running, setRunning] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const alive = useRef(true);
  const busy = useRef(false);
  const settled = useRef(onSettled);

  useEffect(() => {
    settled.current = onSettled;
  }, [onSettled]);

  const drive = useCallback(
    async (retry: boolean) => {
      if (busy.current) return;
      busy.current = true;
      setRunning(true);
      setProblem(null);
      let first = retry;
      try {
        while (alive.current) {
          const res = await fetch(`/api/jobs/${initial.id}${first ? "?retry=1" : ""}`, { method: "POST" });
          first = false;
          const body = (await res.json().catch(() => null)) as { ok?: boolean; error?: string; busy?: boolean; job?: JobState; document?: JobDocumentState | null } | null;
          if (!alive.current) break;
          if (!res.ok || !body?.ok || !body.job) {
            setProblem(body?.error ?? "The job could not be advanced. Try again.");
            break;
          }
          setJob(body.job);
          if (body.job.status === "done" || body.job.status === "failed") {
            settled.current?.(body.job, body.document ?? null);
            router.refresh();
            break;
          }
          // When another tab is already stepping this job, wait for it instead of piling on.
          await sleep(body.busy ? 3000 : 400);
        }
      } catch {
        if (alive.current) setProblem("The connection dropped. The pages already read are saved: resume to carry on.");
      } finally {
        busy.current = false;
        if (alive.current) setRunning(false);
      }
    },
    [initial.id, router],
  );

  useEffect(() => {
    alive.current = true;
    // Started from a timer so the first state change happens outside the effect body.
    const timer = autoStart && (initial.status === "queued" || initial.status === "running") ? setTimeout(() => void drive(false), 0) : null;
    return () => {
      alive.current = false;
      if (timer) clearTimeout(timer);
    };
    // Start once per job: later renders must not restart the loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initial.id]);

  const open = job.status === "queued" || job.status === "running";
  const percent = job.status === "done" ? 100 : job.total > 0 ? Math.min(100, Math.round((job.done / job.total) * 100)) : 0;
  const step =
    job.done === 0 ? "Reading the statement's dates and balances" : job.done >= job.total - 1 ? "Checking the lines against the balances" : "Reading the transaction pages";

  return (
    <div className={cn("space-y-1.5", className)} data-job-status={job.status}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs">
        <span className={cn("flex min-w-0 items-center gap-1.5 font-medium", job.status === "failed" ? "text-bad" : job.status === "done" ? "text-ok" : "text-ai")}>
          {job.status === "failed" ? <CircleAlert className="size-3.5 shrink-0" /> : job.status === "done" ? <CheckCircle2 className="size-3.5 shrink-0" /> : <Sparkles className="size-3.5 shrink-0" />}
          <span className="truncate">
            {job.status === "failed"
              ? "Claude could not finish reading this PDF"
              : job.status === "done"
                ? "Claude finished reading this PDF"
                : running
                  ? `${step}...`
                  : "Claude extraction is paused"}
          </span>
        </span>
        <span className="num text-muted-foreground">
          Step {Math.min(job.done, job.total)} of {job.total}
        </span>
      </div>
      <Progress value={percent} aria-label="PDF extraction progress" className={cn("h-1.5", job.status === "failed" && "*:data-[slot=progress-indicator]:bg-bad")} />
      {open && job.attempts > 0 && job.error ? (
        <p className="text-xs text-warn">
          Attempt {job.attempts} of 3 failed ({job.error}). {running ? "Trying again." : "Resume to try again."}
        </p>
      ) : null}
      {job.status === "failed" && job.error ? <p className="text-xs text-bad">{job.error}</p> : null}
      {problem ? <p className="text-xs text-bad">{problem}</p> : null}
      {!running && (open || job.status === "failed") ? (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          {job.status === "failed" ? (
            <Button type="button" size="sm" variant="outline" className="bg-card" onClick={() => void drive(true)}>
              <RotateCw /> Retry
            </Button>
          ) : (
            <Button type="button" size="sm" variant="outline" className="bg-card" onClick={() => void drive(false)}>
              <Play /> Resume
            </Button>
          )}
          <span className="text-xs text-muted-foreground">
            {job.status === "failed" ? "Picks up from the last page window that was read." : "Nothing runs while this tab is closed."}
          </span>
        </div>
      ) : null}
    </div>
  );
}
