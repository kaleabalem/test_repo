"use client";

import { useId, useState } from "react";

import { Money } from "@/components/app/money";
import { Pill } from "@/components/app/pill";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

/** One side of the comparison: a saved draft, or the categorization as it stands now. */
export interface DraftColumn {
  key: string;
  /** "Draft 2", or "Current, not saved". */
  name: string;
  label: string;
  saved: boolean;
  lineCount: number;
  /** Net amount by category, summed from the draft's own lines. */
  totals: Record<string, number>;
  /** Number of statement lines in each category. */
  counts: Record<string, number>;
}

const lines = (n: number) => (n === 1 ? "1 line" : `${n.toLocaleString("en-US")} lines`);

/**
 * Totals by category for two drafts of the same entity and month, side by side,
 * with the change per category. Nothing is netted across categories: each figure
 * is the sum of that draft's statement lines in the category.
 */
export function TotalsComparison({
  columns,
  defaultFrom,
  defaultTo,
  unclassified,
}: {
  columns: DraftColumn[];
  defaultFrom: string;
  defaultTo: string;
  unclassified: string;
}) {
  const uid = useId();
  const [fromKey, setFromKey] = useState(defaultFrom);
  const [toKey, setToKey] = useState(defaultTo);
  const [changedOnly, setChangedOnly] = useState(false);

  const from = columns.find((c) => c.key === fromKey) ?? columns[0];
  const to = columns.find((c) => c.key === toKey) ?? columns[columns.length - 1];
  const same = from.key === to.key;

  const categories = [...new Set([...Object.keys(from.totals), ...Object.keys(to.totals)])].sort((a, b) => {
    if (a === unclassified) return 1;
    if (b === unclassified) return -1;
    return a.localeCompare(b);
  });
  const rows = categories.map((category) => {
    const before = from.totals[category] ?? null;
    const after = to.totals[category] ?? null;
    return {
      category,
      before,
      after,
      beforeCount: from.counts[category] ?? 0,
      afterCount: to.counts[category] ?? 0,
      delta: (after ?? 0) - (before ?? 0),
    };
  });
  const changed = rows.filter((r) => r.delta !== 0 || r.beforeCount !== r.afterCount);
  const visible = changedOnly ? changed : rows;

  const net = (c: DraftColumn) => Object.values(c.totals).reduce((s, v) => s + v, 0);
  const netFrom = net(from);
  const netTo = net(to);

  const picker = (id: string, value: string, onChange: (v: string) => void, label: string) => (
    <div className="grid gap-1">
      <Label htmlFor={id} className="text-xs text-muted-foreground">
        {label}
      </Label>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger id={id} className="w-full sm:w-64">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {columns.map((c) => (
            <SelectItem key={c.key} value={c.key}>
              {c.name}
              {c.label ? <span className="text-muted-foreground">{c.label}</span> : null}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );

  return (
    <div>
      <div className="flex flex-col gap-3 border-b border-border px-4 py-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
          {picker(`${uid}-from`, from.key, setFromKey, "Compare")}
          {picker(`${uid}-to`, to.key, setToKey, "with")}
        </div>
        <div className="flex items-center gap-2 pb-1.5">
          <Switch id={`${uid}-changed`} checked={changedOnly} onCheckedChange={setChangedOnly} />
          <Label htmlFor={`${uid}-changed`} className="text-[13px] font-normal">
            Only categories that changed
          </Label>
        </div>
      </div>

      {/* Phones: one block per category, so the change is visible without scrolling sideways. */}
      <ul className="divide-y divide-border md:hidden">
        {visible.length === 0 ? (
          <li className="px-4 py-8 text-center text-sm text-muted-foreground">
            {same ? "Choose two different drafts to see what changed." : `No category total changed between ${from.name} and ${to.name}.`}
          </li>
        ) : (
          visible.map((r) => {
            const moved = r.delta !== 0 || r.beforeCount !== r.afterCount;
            return (
              <li key={r.category} className={cn("px-4 py-2.5", moved && "bg-muted/40")}>
                <div className="flex items-start justify-between gap-3">
                  {r.category === unclassified ? (
                    <Pill tone="warn">{r.category}</Pill>
                  ) : (
                    <span className={cn("text-sm", moved && "font-medium")}>{r.category}</span>
                  )}
                  <span className="shrink-0 text-right text-sm">
                    <span className="mr-1.5 text-[11px] text-muted-foreground">Change</span>
                    {r.delta === 0 ? (
                      <span className="num text-muted-foreground">0.00</span>
                    ) : (
                      <Money cents={r.delta} className="font-semibold" />
                    )}
                  </span>
                </div>
                <div className="mt-1 grid grid-cols-2 gap-3 text-xs text-muted-foreground">
                  <MobileFigure name={from.name} cents={r.before} count={r.beforeCount} />
                  <MobileFigure name={to.name} cents={r.after} count={r.afterCount} />
                </div>
              </li>
            );
          })
        )}
        <li className="bg-muted/30 px-4 py-2.5">
          <div className="flex items-start justify-between gap-3">
            <span className="text-sm font-medium">Net of all statement lines</span>
            <span className="shrink-0 text-right text-sm">
              <span className="mr-1.5 text-[11px] text-muted-foreground">Change</span>
              {netTo - netFrom === 0 ? (
                <span className="num text-muted-foreground">0.00</span>
              ) : (
                <Money cents={netTo - netFrom} className="font-semibold" />
              )}
            </span>
          </div>
          <div className="mt-1 grid grid-cols-2 gap-3 text-xs text-muted-foreground">
            <MobileFigure name={from.name} cents={netFrom} count={from.lineCount} />
            <MobileFigure name={to.name} cents={netTo} count={to.lineCount} />
          </div>
        </li>
      </ul>

      <div className="scroll-thin hidden overflow-x-auto md:block">
        <table className="w-full min-w-[560px] text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs font-medium text-muted-foreground">
              <th className="px-4 py-2 font-medium">Category</th>
              <th className="px-3 py-2 text-right font-medium">
                {from.name}
                {from.saved ? null : <span className="sr-only"> (not saved)</span>}
              </th>
              <th className="px-3 py-2 text-right font-medium">{to.name}</th>
              <th className="px-4 py-2 text-right font-medium">Change</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {visible.length === 0 ? (
              <tr>
                <td colSpan={4} className="px-4 py-8 text-center text-sm text-muted-foreground">
                  {same
                    ? "Choose two different drafts to see what changed."
                    : `No category total changed between ${from.name} and ${to.name}.`}
                </td>
              </tr>
            ) : (
              visible.map((r) => {
                const moved = r.delta !== 0 || r.beforeCount !== r.afterCount;
                return (
                  <tr key={r.category} className={cn("align-top", moved && "bg-muted/40")}>
                    <td className="px-4 py-2">
                      {r.category === unclassified ? (
                        <Pill tone="warn">{r.category}</Pill>
                      ) : (
                        <span className={cn(moved && "font-medium")}>{r.category}</span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right whitespace-nowrap">
                      <Figure cents={r.before} count={r.beforeCount} />
                    </td>
                    <td className="px-3 py-2 text-right whitespace-nowrap">
                      <Figure cents={r.after} count={r.afterCount} />
                    </td>
                    <td className="px-4 py-2 text-right whitespace-nowrap">
                      {r.delta === 0 ? (
                        <span className="num text-muted-foreground">0.00</span>
                      ) : (
                        <Money cents={r.delta} className="font-semibold" />
                      )}
                      {r.afterCount !== r.beforeCount ? (
                        <div className="num text-[11px] text-muted-foreground">
                          {r.afterCount > r.beforeCount ? "+" : "-"}
                          {lines(Math.abs(r.afterCount - r.beforeCount))}
                        </div>
                      ) : null}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
          <tfoot>
            <tr className="border-t border-border bg-muted/30 align-top font-medium">
              <td className="px-4 py-2 text-[13px]">Net of all statement lines</td>
              <td className="px-3 py-2 text-right whitespace-nowrap">
                <Figure cents={netFrom} count={from.lineCount} />
              </td>
              <td className="px-3 py-2 text-right whitespace-nowrap">
                <Figure cents={netTo} count={to.lineCount} />
              </td>
              <td className="px-4 py-2 text-right whitespace-nowrap">
                {netTo - netFrom === 0 ? (
                  <span className="num text-muted-foreground">0.00</span>
                ) : (
                  <Money cents={netTo - netFrom} className="font-semibold" />
                )}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>

      <p className="border-t border-border px-4 py-2.5 text-xs text-muted-foreground">
        {same
          ? "Both sides show the same draft."
          : `${changed.length === 0 ? "No category" : changed.length === 1 ? "1 category" : `${changed.length} categories`} changed between ${from.name} and ${to.name}.`}{" "}
        Each figure is the sum of that draft&apos;s statement lines in the category, signed by its effect on the account
        balance (money out in parentheses). Reclassifying a line moves its amount between categories, so the net of all
        lines changes only when a statement line was added or removed.
      </p>
    </div>
  );
}

function MobileFigure({ name, cents, count }: { name: string; cents: number | null; count: number }) {
  return (
    <div>
      <div className="text-[11px]">{name}</div>
      {cents === null ? (
        <div>No lines</div>
      ) : (
        <div>
          <Money cents={cents} className="text-foreground" />
          <span className="num ml-1.5 text-[11px]">{lines(count)}</span>
        </div>
      )}
    </div>
  );
}

function Figure({ cents, count }: { cents: number | null; count: number }) {
  if (cents === null) {
    return <span className="text-xs text-muted-foreground">No lines</span>;
  }
  return (
    <>
      <Money cents={cents} />
      <div className="num text-[11px] text-muted-foreground">{lines(count)}</div>
    </>
  );
}
