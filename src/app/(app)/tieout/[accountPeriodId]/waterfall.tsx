import { Money } from "@/components/app/money";
import { Section } from "@/components/app/page-header";
import type { Waterfall, WaterfallItem, WaterfallSection } from "@/lib/engine/tieout";
import { formatDate, plural, redactSensitive } from "@/lib/format";
import { cn } from "@/lib/utils";

import { CiteChip } from "../workspace-context";

/** Where a waterfall item's citation jumps to in the side-by-side view. */
function rowKeyOf(item: WaterfallItem): string | null {
  if (item.statement_line_id) return `line:${item.statement_line_id}`;
  if (item.qbo_transaction_id) return `txn:${item.qbo_transaction_id}`;
  return null;
}

/**
 * Bank balance to posted balance, item by item. Starts at the statement ending
 * balance, takes each group of cited items in turn with its subtotal, arrives at
 * the QBO balance those items imply, and compares it with the actual QBO
 * balance. Whatever is left is the unexplained amount, shown to the cent.
 */
export function WaterfallCard({
  waterfall: w,
  statementCite,
  qboCite,
  tieoutRun,
}: {
  waterfall: Waterfall;
  statementCite: string;
  qboCite: string;
  tieoutRun: boolean;
}) {
  // Running balance after each section, built without reassigning during render.
  const steps = w.sections.reduce<{ section: (typeof w.sections)[number]; after: number | null }[]>((acc, s) => {
    const before = acc.length ? acc[acc.length - 1].after : w.statement_ending_cents;
    const after = before === null ? null : before + (s.effect === "subtract" ? -s.total_cents : s.total_cents);
    return [...acc, { section: s, after }];
  }, []);
  const unexplained = w.unexplained_cents;

  return (
    <Section
      title="Bank balance to posted balance"
      description="From the statement ending balance to the QBO balance, one cited item at a time."
      className="scroll-mt-20"
      bodyClassName="text-sm"
    >
      <div id="waterfall" className="scroll-mt-24">
        <BalanceRow label="Statement ending balance" cite={statementCite} cents={w.statement_ending_cents} missing="Not uploaded" strong />

        {!tieoutRun ? (
          <div className="border-t border-border bg-idle-soft px-4 py-2.5 text-xs text-muted-foreground">
            The tie-out has not been run, so there are no cited items yet.
          </div>
        ) : null}

        {steps.map(({ section, after }) => (
          <SectionBlock key={section.key} section={section} after={after} />
        ))}

        <BalanceRow
          label="Expected QBO balance"
          cite="Statement ending balance after every cited item"
          cents={w.expected_qbo_cents}
          missing="Not known"
          strong
          className="border-t-2 border-foreground/20"
        />
        <BalanceRow label="Actual QBO balance" cite={qboCite} cents={w.qbo_balance_cents} missing="Not on file" />

        <div
          id="waterfall-result"
          data-testid="waterfall-unexplained"
          className={cn(
            "flex scroll-mt-24 items-center justify-between gap-3 border-t px-4 py-3",
            unexplained === null
              ? "border-border bg-idle-soft text-muted-foreground"
              : unexplained === 0 && tieoutRun
                ? "border-ok-line bg-ok-soft text-ok"
                : unexplained === 0
                  ? "border-border bg-idle-soft"
                  : "border-bad-line bg-bad-soft text-bad",
          )}
        >
          <div className="min-w-0">
            <div className="font-semibold">Unexplained</div>
            <div className="text-xs opacity-80">Expected QBO balance minus actual QBO balance. Never adjusted, never plugged.</div>
          </div>
          {unexplained === null ? (
            <span className="text-sm font-semibold">Not known</span>
          ) : (
            <Money cents={unexplained} symbol className="text-base font-semibold" />
          )}
        </div>
      </div>
    </Section>
  );
}

function BalanceRow({
  label,
  cite,
  cents,
  missing,
  strong,
  className,
}: {
  label: string;
  cite: string;
  cents: number | null;
  missing: string;
  strong?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("flex items-baseline justify-between gap-3 border-t border-border px-4 py-2.5 first:border-t-0", className)}>
      <div className="min-w-0">
        <div className={cn(strong && "font-semibold")}>{label}</div>
        <div className="text-xs text-muted-foreground">{cite}</div>
      </div>
      {cents === null ? (
        <span className="text-sm text-muted-foreground">{missing}</span>
      ) : (
        <Money cents={cents} symbol className={cn(strong && "font-semibold")} />
      )}
    </div>
  );
}

function SectionBlock({ section: s, after }: { section: WaterfallSection; after: number | null }) {
  const verb = s.effect === "subtract" ? "Less" : "Add";
  const unit = s.key === "qbo_only" ? "QBO row" : s.key === "amount_mismatch" ? "pair" : "statement line";
  return (
    <div data-section={s.key} className="border-t border-border">
      <div className="flex items-baseline justify-between gap-3 bg-muted/40 px-4 py-2">
        <div className="min-w-0">
          <div className="text-xs font-semibold">
            <span className="text-muted-foreground">{verb}:</span> {s.title}
          </div>
          <div className="text-[11px] text-muted-foreground">{s.hint}</div>
        </div>
        <span className="num shrink-0 text-xs text-muted-foreground">{s.items.length === 0 ? "None" : plural(s.items.length, unit)}</span>
      </div>

      {s.items.length > 0 ? (
        <>
          <ul className="divide-y divide-border/60">
            {s.items.map((item) => (
              <li key={item.ref} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-1 px-4 py-1.5">
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
                  <CiteChip label={item.ref} rowKey={rowKeyOf(item)} />
                  <span className="num text-xs text-muted-foreground">{formatDate(item.date)}</span>
                  <span className="min-w-0 break-words text-[13px]">{redactSensitive(item.description)}</span>
                </div>
                <Money cents={item.amount_cents} className="text-right text-[13px]" />
              </li>
            ))}
          </ul>
          <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 border-t border-border px-4 py-2 text-xs">
            <span className="text-muted-foreground">
              Subtotal of {plural(s.items.length, unit)}, {s.effect === "subtract" ? "taken off" : "added to"} the balance
            </span>
            <Money cents={s.total_cents} className="text-right font-semibold" />
            <span className="text-muted-foreground">Balance after this step</span>
            <Money cents={after} className="text-right text-muted-foreground" />
          </div>
        </>
      ) : null}
    </div>
  );
}
