"use client";

import { Mask, Money } from "@/components/app/money";
import { Pill, type Tone } from "@/components/app/pill";
import { ConfidenceBadge } from "@/components/app/status-pill";
import type { HoldStatus } from "@/lib/db/types";
import { UNCLASSIFIED } from "@/lib/engine/rules";
import { formatDate } from "@/lib/format";
import { cn } from "@/lib/utils";

import { FLAG_INFO, HOLD_STATUS_LABEL, SPLIT_CATEGORY, type AccountView, type HoldView } from "./hold-logic";

export const STATUS_TONE: Record<HoldStatus, Tone> = {
  open: "warn",
  client_question: "warn",
  internal_question: "warn",
  approved: "ok",
  batched: "ai",
  posted: "ok",
  dismissed: "idle",
};

/** Where the suggestion on a hold comes from, as one line: statement line, then the evidence. */
export function sourceLine(hold: HoldView): string {
  const parts = [hold.line_no !== null ? `Statement line ${hold.line_no}` : "No statement line"];
  if (hold.rule_name && hold.evidence_type === "standing_rule") parts.push(`Standing rule: ${hold.rule_name}`);
  else if (hold.citation) parts.push(hold.citation);
  if (hold.source === "claude") parts.push("Suggested by Claude");
  return `${parts.map((p) => p.trim().replace(/[.\s]+$/, "")).join(". ")}.`;
}

/** One held line in the queue. Clicking it opens the line in the detail panel. */
export function HoldCard({
  hold,
  account,
  selected,
  onSelect,
}: {
  hold: HoldView;
  account: AccountView | undefined;
  selected: boolean;
  onSelect: () => void;
}) {
  const pending = hold.status === "open" || hold.status === "client_question" || hold.status === "internal_question";
  const decided = hold.status === "approved" || hold.status === "batched" || hold.status === "posted";
  const category = hold.suggested_category && hold.suggested_category !== UNCLASSIFIED ? hold.suggested_category : null;

  return (
    <div
      id={`hold-${hold.id}`}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      data-testid="hold-card"
      data-status={hold.status}
      data-evidence={hold.evidence_type}
      data-selected={selected || undefined}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}
      className={cn(
        "cursor-pointer scroll-mt-24 rounded-lg border bg-card px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
        selected ? "border-foreground/50 ring-1 ring-foreground/30" : "border-border hover:border-input",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
          <span className="num font-medium text-foreground">{formatDate(hold.txn_date)}</span>
          <span className="truncate">
            {account?.name ?? "Unknown account"} <Mask last4={account?.mask} />
          </span>
          {hold.status !== "open" ? <Pill tone={STATUS_TONE[hold.status]}>{HOLD_STATUS_LABEL[hold.status]}</Pill> : null}
          {hold.questions.map((q) => (
            <span key={q.id} className="num text-[11px]" title={q.question_text}>
              Question #{q.question_no}
            </span>
          ))}
        </div>
        <Money cents={hold.amount_cents} className="shrink-0 text-sm font-semibold" />
      </div>

      <div className="mt-1 text-sm font-medium break-words">{hold.bank_description}</div>

      {decided ? (
        <div className="mt-1.5 space-y-1">
          <div className="text-xs">
            <span className="text-muted-foreground">Approved as </span>
            <span className="font-semibold">
              {hold.decided_category === SPLIT_CATEGORY ? `Split across ${hold.decided_splits?.length ?? 0} categories` : hold.decided_category}
            </span>
            {hold.decided_by ? <span className="text-muted-foreground"> by {hold.decided_by}</span> : null}
          </div>
          {hold.decided_memo ? <div className="truncate font-mono text-[11px] text-muted-foreground">{hold.decided_memo}</div> : null}
        </div>
      ) : (
        <div className="mt-1.5 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {category ? (
              <span className="text-xs font-semibold">{category}</span>
            ) : hold.evidence_type !== "none" ? (
              <span className="text-xs font-semibold text-bad">{UNCLASSIFIED}</span>
            ) : null}
            <ConfidenceBadge confidence={hold.confidence} evidence={hold.evidence_type} />
            {hold.in_lane ? <Pill tone="ai">Pre-approved lane</Pill> : null}
            {hold.guardrail_flags.map((f) => (
              <Pill key={f} tone={FLAG_INFO[f].tone} data-flag={f}>
                {FLAG_INFO[f].label}
              </Pill>
            ))}
          </div>
          {hold.suggested_memo && category ? (
            <div className="truncate font-mono text-[11px] text-muted-foreground" title={hold.suggested_memo}>
              {hold.suggested_memo}
            </div>
          ) : null}
        </div>
      )}

      <div className="mt-1.5 text-[11px] leading-snug text-muted-foreground">
        <span>{sourceLine(hold)}</span>
        {pending && hold.hold_reason ? <span className="text-foreground/70"> Held: {hold.hold_reason}</span> : null}
      </div>
    </div>
  );
}
