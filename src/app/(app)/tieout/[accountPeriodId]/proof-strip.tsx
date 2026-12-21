"use client";

import { Equal, Minus } from "lucide-react";

import { Money } from "@/components/app/money";
import { Pill, type Tone } from "@/components/app/pill";
import { plural } from "@/lib/format";
import { cn } from "@/lib/utils";

import type { ProofState } from "../model";
import { scrollToId, useTieoutWorkspace } from "../workspace-context";

const STATE_PILL: Record<ProofState, { tone: Tone; label: string }> = {
  tied: { tone: "ok", label: "Tied out to the cent" },
  open: { tone: "bad", label: "Unexplained amount" },
  not_run: { tone: "idle", label: "Tie-out not run" },
  missing: { tone: "idle", label: "Waiting on a balance" },
};

const RESULT_STYLE: Record<ProofState, string> = {
  tied: "bg-ok-soft text-ok",
  open: "bg-bad-soft text-bad",
  not_run: "bg-idle-soft text-foreground",
  missing: "bg-idle-soft text-muted-foreground",
};

const RESULT_NOTE: Record<ProofState, string> = {
  tied: "Every cent of the difference is cited",
  open: "No cited item explains this",
  not_run: "Not proven yet: run the tie-out",
  missing: "Nothing to prove yet",
};

/**
 * The tie-out as one equation:
 *
 *   Statement ending balance  minus  QBO balance  =  Difference
 *   Difference  minus  Explained by N cited items  =  Unexplained
 *
 * Every figure is exact and every term opens the rows behind it. The result is
 * emerald only when the tie-out has run and Unexplained is exactly $0.00. There
 * is no control here that changes a figure.
 */
export function ProofStrip({
  state,
  statementCents,
  qboCents,
  differenceCents,
  explainedCents,
  unexplainedCents,
  cited,
  sentence,
  statementCite,
  qboCite,
}: {
  state: ProofState;
  statementCents: number | null;
  qboCents: number | null;
  differenceCents: number | null;
  explainedCents: number;
  unexplainedCents: number | null;
  cited: number;
  sentence: string;
  statementCite: string;
  qboCite: string;
}) {
  const ws = useTieoutWorkspace();
  const pill = STATE_PILL[state];
  const ran = state === "tied" || state === "open";

  return (
    <section aria-label="Proof" data-testid="proof-strip" data-state={state} className="card-surface overflow-hidden">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
        <h2 className="text-sm font-semibold">Proof</h2>
        <Pill tone={pill.tone} dot>
          {pill.label}
        </Pill>
      </header>

      <div className="flex flex-col divide-y divide-border lg:flex-row lg:items-stretch lg:divide-y-0">
        <Term
          label="Statement ending balance"
          cents={statementCents}
          cite={statementCite}
          missing="Not uploaded"
          hint="Show every statement line"
          onClick={() => ws.show("all")}
        />
        <Term
          op="minus"
          label="QBO balance"
          cents={qboCents}
          cite={qboCite}
          missing="Not on file"
          hint="Go to the QBO balance and feed cutoff"
          onClick={() => scrollToId("inputs")}
        />
        <Term
          op="equals"
          label="Difference"
          cents={differenceCents}
          cite="Statement minus QBO"
          missing="Not known"
          hint="Go to the waterfall"
          onClick={() => scrollToId("waterfall")}
        />
        <Term
          op="minus"
          label={`Explained by ${plural(cited, "cited item")}`}
          cents={ran || cited > 0 ? explainedCents : null}
          cite={cited > 0 ? "Each item cites its line or QBO row" : ran ? "No unmatched or mismatched rows" : "Nothing matched yet"}
          missing="Not run"
          hint="Show the cited items"
          onClick={() => ws.show("cited")}
        />

        <div className={cn("flex items-stretch lg:w-[23%] lg:min-w-52 lg:border-l lg:border-border", RESULT_STYLE[state])}>
          <Operator op="equals" className="lg:hidden" />
          <button
            type="button"
            data-testid="proof-unexplained"
            title={state === "open" ? "Go to what is on file about the unexplained amount" : "Go to the end of the waterfall"}
            onClick={() => scrollToId(state === "open" ? "unexplained" : "waterfall-result")}
            className="flex w-full cursor-pointer items-center justify-between gap-3 px-3 py-3 text-left transition-colors hover:bg-foreground/[0.03] focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none focus-visible:ring-inset lg:flex-col lg:items-start lg:justify-center lg:gap-1 lg:px-5 lg:py-4"
          >
            <span className="min-w-0">
              <span className="flex items-center gap-1.5 text-xs font-semibold">
                <Equal aria-hidden className="hidden size-3.5 lg:block" />
                Unexplained
              </span>
              <span className="block text-[11px] opacity-80 lg:hidden">{RESULT_NOTE[state]}</span>
            </span>
            {unexplainedCents === null ? (
              <span className="text-sm font-semibold lg:text-base">Not known</span>
            ) : (
              <Money cents={unexplainedCents} symbol className="text-lg font-semibold tracking-tight lg:text-2xl" />
            )}
            <span className="hidden text-[11px] opacity-80 lg:block">{RESULT_NOTE[state]}</span>
          </button>
        </div>
      </div>

      <p data-testid="proof-sentence" className="border-t border-border px-4 py-3 text-sm text-pretty text-foreground/90">
        {sentence}
      </p>
    </section>
  );
}

function Operator({ op, className }: { op: "minus" | "equals"; className?: string }) {
  const Icon = op === "minus" ? Minus : Equal;
  return (
    <span role="img" aria-label={op} className={cn("flex w-8 shrink-0 items-center justify-center text-muted-foreground lg:w-5", className)}>
      <Icon aria-hidden className="size-3.5" />
    </span>
  );
}

function Term({
  op,
  label,
  cents,
  cite,
  missing,
  hint,
  onClick,
}: {
  op?: "minus" | "equals";
  label: string;
  cents: number | null;
  cite: string;
  missing: string;
  hint: string;
  onClick: () => void;
}) {
  return (
    <div className="flex min-w-0 items-stretch lg:flex-1">
      {op ? <Operator op={op} /> : <span aria-hidden className="w-8 shrink-0 lg:hidden" />}
      <button
        type="button"
        title={hint}
        onClick={onClick}
        className="flex w-full min-w-0 cursor-pointer items-center justify-between gap-3 px-3 py-2.5 text-left transition-colors hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none focus-visible:ring-inset lg:flex-col lg:items-start lg:justify-center lg:gap-1 lg:px-3 lg:py-4"
      >
        <span className="min-w-0">
          <span className="block text-xs font-medium text-muted-foreground">{label}</span>
          <span className="block truncate text-[11px] text-muted-foreground/80 lg:hidden">{cite}</span>
        </span>
        {cents === null ? (
          <span className="text-sm font-medium text-muted-foreground lg:text-base">{missing}</span>
        ) : (
          <Money cents={cents} symbol className="text-base font-semibold tracking-tight lg:text-lg" />
        )}
        <span title={cite} className="hidden max-w-full truncate text-[11px] text-muted-foreground/80 lg:block">
          {cite}
        </span>
      </button>
    </div>
  );
}
