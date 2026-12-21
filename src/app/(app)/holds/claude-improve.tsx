"use client";

import { ChevronRight, RotateCcw, Sparkles } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";

import { Mask } from "@/components/app/money";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import type { ID } from "@/lib/db/types";
import { plural } from "@/lib/format";
import { cn } from "@/lib/utils";

import { retryClaudeJobAction, startClaudeJobAction, stepClaudeJobAction } from "./actions";
import type { AccountView, ClaudeJobView, EntityView } from "./hold-logic";

/** Stops a review that never finishes from looping forever in the browser. */
const MAX_STEPS = 400;

interface RowState {
  job: ClaudeJobView | null;
  busy: boolean;
  error: string | null;
}

function AccountRow({ account, entity, llmReady }: { account: AccountView; entity: EntityView | undefined; llmReady: boolean }) {
  const router = useRouter();
  const [state, setState] = useState<RowState>({ job: account.job, busy: false, error: null });
  const job = state.job;
  const failed = job?.status === "failed";
  const unfinished = job && (job.status === "queued" || job.status === "running");
  const pct = job && job.total > 0 ? Math.round((job.done / job.total) * 100) : 0;

  /** Step the job until it is done or failed. Each step is one short server action, so a long statement survives timeouts. */
  async function drive(first: ClaudeJobView) {
    let current = first;
    setState({ job: current, busy: true, error: null });
    for (let i = 0; i < MAX_STEPS && (current.status === "queued" || current.status === "running"); i++) {
      const res = await stepClaudeJobAction(current.id).catch((err: unknown) => ({
        ok: false as const,
        error: err instanceof Error ? err.message : "Claude did not respond.",
      }));
      if (!res.ok || !res.data) {
        setState({ job: current, busy: false, error: res.ok ? "Claude did not respond." : res.error });
        return;
      }
      current = res.data;
      setState({ job: current, busy: true, error: null });
    }
    setState({ job: current, busy: false, error: current.status === "failed" ? (current.error ?? "Claude did not respond.") : null });
    if (current.status === "done") toast.success("Claude finished. Suggestions were updated; every line still waits for your approval.");
    router.refresh();
  }

  async function start() {
    if (!account.account_period_id) return;
    setState((s) => ({ ...s, busy: true, error: null }));
    const res = await startClaudeJobAction(account.account_period_id).catch((err: unknown) => ({
      ok: false as const,
      error: err instanceof Error ? err.message : "The review could not be started.",
    }));
    if (!res.ok || !res.data) {
      setState((s) => ({ ...s, busy: false, error: res.ok ? "The review could not be started." : res.error }));
      return;
    }
    await drive(res.data);
  }

  async function retry(jobId: ID) {
    setState((s) => ({ ...s, busy: true, error: null }));
    const res = await retryClaudeJobAction(jobId).catch((err: unknown) => ({
      ok: false as const,
      error: err instanceof Error ? err.message : "The review could not be retried.",
    }));
    if (!res.ok || !res.data) {
      setState((s) => ({ ...s, busy: false, error: res.ok ? "The review could not be retried." : res.error }));
      return;
    }
    await drive(res.data);
  }

  const nothing = account.claude_eligible === 0 && !unfinished && !failed;
  return (
    <li data-testid="claude-account" className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:gap-4">
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium">
          {entity?.short_name} {account.name} <Mask last4={account.mask} />
        </div>
        <div className="text-xs text-muted-foreground">
          {nothing
            ? "No open lines left for Claude to review. Lines backed by a standing rule are skipped."
            : `${plural(account.claude_eligible, "open line")} Claude can review. Lines backed by a standing rule are skipped.`}
        </div>
        {job && (state.busy || unfinished || failed) ? (
          <div className="mt-2">
            <Progress value={pct} aria-label="Claude review progress" className={cn("h-1.5", failed && "[&_[data-slot=progress-indicator]]:bg-bad")} />
            <div className="mt-1 text-xs text-muted-foreground">
              <span className="num">
                {job.done} of {job.total}
              </span>{" "}
              lines reviewed{state.busy ? "..." : failed ? ", stopped" : ", paused"}
            </div>
          </div>
        ) : null}
        {state.error || (failed && job?.error) ? (
          <p role="alert" className="mt-1 text-xs text-bad">
            {state.error ?? job?.error} Progress is saved: a retry resumes from the last finished batch.
          </p>
        ) : null}
      </div>
      <div className="shrink-0">
        {failed && job ? (
          <Button size="sm" variant="outline" disabled={state.busy || !llmReady} onClick={() => retry(job.id)}>
            <RotateCcw />
            Retry
          </Button>
        ) : unfinished && job && !state.busy ? (
          <Button size="sm" variant="outline" disabled={!llmReady} onClick={() => drive(job)}>
            Resume
          </Button>
        ) : (
          <Button
            size="sm"
            variant="outline"
            disabled={!llmReady || state.busy || nothing || !account.account_period_id}
            onClick={start}
            data-testid="claude-start"
          >
            <Sparkles />
            {state.busy ? "Reviewing..." : "Improve suggestions with Claude"}
          </Button>
        )}
      </div>
    </li>
  );
}

/**
 * "Improve suggestions with Claude", one account at a time. Claude only rewrites
 * suggestions on open holds: nothing is approved, and the guardrails still apply
 * to everything it returns.
 */
export function ClaudeImprove({
  accounts,
  entities,
  llmReady,
}: {
  accounts: AccountView[];
  entities: EntityView[];
  llmReady: boolean;
}) {
  const [open, setOpen] = useState(false);
  const entityById = new Map(entities.map((e) => [e.id, e]));
  const rows = accounts.filter((a) => a.claude_eligible > 0 || (a.job && a.job.status !== "done"));
  const eligible = rows.reduce((n, a) => n + a.claude_eligible, 0);
  if (rows.length === 0) return null;

  return (
    <section data-testid="claude-improve" className="overflow-hidden rounded-xl border border-ai-line bg-ai-soft">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2.5 px-3 py-2 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <Sparkles className="size-4 shrink-0 text-ai" />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold text-ai">Improve suggestions with Claude</div>
          <div className="text-xs text-foreground/75">
            {llmReady
              ? `${plural(eligible, "open line")} on ${plural(rows.length, "account")} can be reviewed. Claude only rewrites suggestions: nothing is approved.`
              : "Claude is not configured here (no ANTHROPIC_API_KEY), so this is turned off. Suggestions come from standing rules and the built-in classifier."}
          </div>
        </div>
        <ChevronRight className={cn("size-4 shrink-0 text-ai transition-transform", open && "rotate-90")} />
      </button>
      {open ? (
        <ul className="divide-y divide-ai-line border-t border-ai-line bg-card">
          {rows.map((a) => (
            <AccountRow key={a.id} account={a} entity={entityById.get(a.entity_id)} llmReady={llmReady} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}
