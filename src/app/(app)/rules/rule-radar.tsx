"use client";

import { ArrowRight, Radar } from "lucide-react";
import { useState } from "react";

import { Money } from "@/components/app/money";
import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { formatDate, plural } from "@/lib/format";
import type { RadarCard } from "@/lib/services/rules";
import { cn } from "@/lib/utils";

import { createRuleFromRadarAction } from "./actions";
import { RuleDialog } from "./rule-dialog";
import {
  amountRangeLabel,
  DIRECTION_SHORT,
  historyRangeLabel,
  MATCH_TYPE_LABEL,
  ruleFormFrom,
  type RuleEntityView,
  type RuleFormState,
} from "./rule-logic";

/**
 * Rule Radar for ONE entity: payees the CPA approved to the same category three
 * or more times with no rule covering them. The radar only proposes. A rule
 * exists only after the CPA creates it.
 */
export function RuleRadar({ entity, cards }: { entity: RuleEntityView; cards: RadarCard[] }) {
  const [review, setReview] = useState<RuleFormState | null>(null);
  const { pending, run } = useAction();
  if (cards.length === 0) return null;

  return (
    <section data-testid={`radar-${entity.id}`} className="overflow-hidden rounded-xl border border-ai-line bg-ai-soft">
      <header className="flex flex-wrap items-start justify-between gap-2 px-4 pt-3 pb-2">
        <div className="flex min-w-0 items-start gap-2.5">
          <Radar className="mt-0.5 size-4 shrink-0 text-ai" />
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-ai">Rule Radar for {entity.short_name}</h3>
            <p className="mt-0.5 text-xs text-foreground/75">
              The radar only proposes. A rule exists only after you create it. Each suggestion is a payee you approved to the same
              category three or more times with no rule covering it.
            </p>
          </div>
        </div>
        <span className="num rounded-full border border-ai-line bg-card px-2 py-0.5 text-[11px] font-semibold text-ai">
          {plural(cards.length, "suggestion")}
        </span>
      </header>

      <div className="grid gap-3 px-4 pb-4 lg:grid-cols-2">
        {cards.map((card) => {
          const b = card.backtest;
          const conflicts = b.conflict_count;
          return (
            <article key={card.group_key} data-testid="radar-card" className="flex flex-col gap-3 rounded-lg border border-ai-line bg-card p-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="text-sm font-semibold">{card.input.name}</span>
                  <ArrowRight className="size-3.5 text-muted-foreground" />
                  <span className="text-sm font-semibold text-ai">{card.input.target_category}</span>
                </div>
                <div className="mt-1 text-xs text-muted-foreground">
                  {MATCH_TYPE_LABEL[card.input.match_type]}{" "}
                  <span className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">{card.input.pattern}</span>,{" "}
                  {DIRECTION_SHORT[card.input.direction].toLowerCase()}, {amountRangeLabel(null, null).toLowerCase()}, all accounts of{" "}
                  {entity.short_name}
                </div>
                <div className="mt-1.5 font-mono text-[11px] break-words text-muted-foreground">
                  {card.input.event} | {card.input.bucket} | {card.input.payee_label} | {card.input.detail_template} || bank text
                </div>
              </div>

              <dl className="grid grid-cols-2 gap-2 text-xs">
                <div className="rounded-md border border-border px-2.5 py-1.5">
                  <dt className="text-[11px] text-muted-foreground">Your approvals behind it</dt>
                  <dd className="mt-0.5">
                    <span className="num font-semibold">{card.support}</span> lines, <Money cents={card.total_cents} symbol className="font-semibold" />
                    <span className="block text-[11px] text-muted-foreground">
                      {formatDate(card.first_date)} to {formatDate(card.last_date, { year: true })}
                    </span>
                  </dd>
                </div>
                <div className={cn("rounded-md border px-2.5 py-1.5", conflicts > 0 ? "border-bad-line bg-bad-soft" : "border-border")}>
                  <dt className="text-[11px] text-muted-foreground">Backtest, {historyRangeLabel(b.range)}</dt>
                  <dd className="mt-0.5">
                    <span className="num font-semibold">{b.matched}</span> matched: <span className="num">{b.agreeing}</span> already{" "}
                    {card.input.target_category}, <span className="num">{b.undecided}</span> not categorized yet,{" "}
                    <span className={cn("num", conflicts > 0 && "font-semibold text-bad")}>{conflicts}</span> categorized differently
                  </dd>
                </div>
              </dl>

              <div className="mt-auto flex flex-wrap items-center justify-end gap-2">
                <Button size="sm" variant="outline" disabled={pending} onClick={() => setReview(ruleFormFrom(card.input))}>
                  {conflicts > 0 ? `Review ${plural(conflicts, "conflict")}` : "Review and edit"}
                </Button>
                {conflicts === 0 ? (
                  <Button
                    size="sm"
                    disabled={pending}
                    data-testid="radar-create"
                    onClick={() => run(() => createRuleFromRadarAction(entity.id, card.group_key, false))}
                  >
                    Create rule
                  </Button>
                ) : null}
              </div>
            </article>
          );
        })}
      </div>

      <RuleDialog entity={entity} initial={review} open={review !== null} onOpenChange={(open) => !open && setReview(null)} />
    </section>
  );
}
