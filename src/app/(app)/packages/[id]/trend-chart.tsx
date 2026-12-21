"use client";

import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis, type TooltipContentProps } from "recharts";

import type { TrendPoint } from "@/lib/engine/reports";
import { formatMoney, formatUsd, monthShort, periodLabel } from "@/lib/format";

/**
 * Series colors. Two series, so two categorical hues, checked for color-blind
 * separation and contrast on both the light and the dark card. Teal and amber
 * are the app's chart colors 1 and 3. Chart color 2 is indigo, which this app
 * reserves for Claude, so it is skipped here. Neither color is a status: the
 * legend, the tooltip and the figures table carry the meaning.
 */
const INCOME = "#0d9488";
const COSTS = "#d97706";

interface Point extends TrendPoint {
  income: number;
  costs: number;
}

function TrendTooltip({ active, payload }: TooltipContentProps) {
  const point = payload?.[0]?.payload as Point | undefined;
  if (!active || !point) return null;
  return (
    <div className="rounded-lg border border-border bg-popover px-3 py-2 text-xs shadow-md">
      <div className="font-medium text-foreground">{periodLabel(point.period, { long: true })}</div>
      <dl className="mt-1.5 grid grid-cols-[auto_auto] items-baseline gap-x-4 gap-y-1">
        <dt className="flex items-center gap-1.5 text-muted-foreground">
          <span className="h-0.5 w-3 rounded-full" style={{ background: INCOME }} />
          Income
        </dt>
        <dd className="num text-right font-semibold text-foreground">{formatUsd(point.income_cents)}</dd>
        <dt className="flex items-center gap-1.5 text-muted-foreground">
          <span className="h-0.5 w-3 rounded-full" style={{ background: COSTS }} />
          Costs and expenses
        </dt>
        <dd className="num text-right font-semibold text-foreground">{formatUsd(point.costs_cents)}</dd>
        <dt className="text-muted-foreground">Net income</dt>
        <dd className="num text-right text-foreground">{formatUsd(point.net_income_cents)}</dd>
      </dl>
    </div>
  );
}

const axisDollars = (max: number) => (v: number) => {
  if (max >= 1_000_000) return `$${(v / 1_000_000).toFixed(1)}M`;
  if (max >= 10_000) return `$${Math.round(v / 1_000)}K`;
  return `$${Math.round(v).toLocaleString("en-US")}`;
};

/**
 * Income against costs for each month that has a Profit and Loss on file.
 * Costs are Cost of Goods Sold plus Expenses, the same total the commentary
 * calls "costs and expenses". On screen only: the chart is not part of the PDF.
 */
export function TrendChart({ points }: { points: TrendPoint[] }) {
  const data: Point[] = points.map((p) => ({ ...p, income: p.income_cents / 100, costs: p.costs_cents / 100 }));
  const max = Math.max(0, ...data.flatMap((p) => [p.income, p.costs]));
  const min = Math.min(0, ...data.flatMap((p) => [p.income, p.costs]));
  const spansYears = new Set(data.map((p) => p.period.slice(0, 4))).size > 1;
  const first = data[0];
  const last = data[data.length - 1];

  return (
    <figure data-chart="income-vs-costs">
      <figcaption className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 pt-3">
        <div className="min-w-0">
          <div className="text-sm font-semibold">Income versus costs by month</div>
          <div className="text-xs text-muted-foreground">
            {first.period === last.period
              ? periodLabel(first.period, { long: true })
              : `${periodLabel(first.period)} to ${periodLabel(last.period)}`}
            , every month with a Profit and Loss on file. On screen only, not part of the PDF.
          </div>
        </div>
        <ul className="flex items-center gap-4 text-xs text-muted-foreground">
          <li className="flex items-center gap-1.5">
            <span className="size-2.5 rounded-[3px]" style={{ background: INCOME }} />
            Income
          </li>
          <li className="flex items-center gap-1.5">
            <span className="size-2.5 rounded-[3px]" style={{ background: COSTS }} />
            Costs and expenses
          </li>
        </ul>
      </figcaption>

      <div
        role="img"
        aria-label={`Income versus costs by month: ${data
          .map((p) => `${periodLabel(p.period)} income ${formatUsd(p.income_cents)}, costs ${formatUsd(p.costs_cents)}`)
          .join("; ")}`}
        className="mt-2 h-52 w-full px-2"
      >
        <ResponsiveContainer width="100%" height="100%" initialDimension={{ width: 320, height: 208 }}>
          <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }} barCategoryGap="30%" barGap={2}>
            <CartesianGrid vertical={false} stroke="var(--border)" />
            <XAxis
              dataKey="period"
              tickFormatter={(p: string) => (spansYears || data.length <= 3 ? periodLabel(p) : monthShort(p))}
              tickLine={false}
              axisLine={{ stroke: "var(--input)" }}
              tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
              tickMargin={6}
              interval={0}
            />
            <YAxis
              width={52}
              tickFormatter={axisDollars(Math.max(max, -min))}
              tickLine={false}
              axisLine={false}
              tick={{ fill: "var(--muted-foreground)", fontSize: 11, fontFamily: "var(--font-mono)" }}
              tickCount={4}
              domain={[min < 0 ? "auto" : 0, max === 0 ? 1 : "auto"]}
            />
            <Tooltip content={TrendTooltip} cursor={{ fill: "var(--accent)", opacity: 0.6 }} isAnimationActive={false} />
            <Bar dataKey="income" name="Income" fill={INCOME} radius={[4, 4, 0, 0]} maxBarSize={24} isAnimationActive={false} />
            <Bar dataKey="costs" name="Costs and expenses" fill={COSTS} radius={[4, 4, 0, 0]} maxBarSize={24} isAnimationActive={false} />
          </BarChart>
        </ResponsiveContainer>
      </div>

      <details className="border-t border-border px-4 py-2 text-xs" data-chart-table>
        <summary className="cursor-pointer text-muted-foreground select-none hover:text-foreground">Figures behind the chart</summary>
        <div className="mt-2 overflow-x-auto">
          <table className="w-full min-w-[420px] text-left">
            <thead className="text-[11px] text-muted-foreground">
              <tr>
                <th className="py-1 pr-3 font-medium">Month</th>
                <th className="px-3 py-1 text-right font-medium">Income</th>
                <th className="px-3 py-1 text-right font-medium">Costs and expenses</th>
                <th className="py-1 pl-3 text-right font-medium">Net income</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {data.map((p) => (
                <tr key={p.period}>
                  <td className="py-1 pr-3">{periodLabel(p.period, { long: true })}</td>
                  <td className="num px-3 py-1 text-right">{formatMoney(p.income_cents)}</td>
                  <td className="num px-3 py-1 text-right">{formatMoney(p.costs_cents)}</td>
                  <td className="num py-1 pl-3 text-right">{formatMoney(p.net_income_cents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-muted-foreground">
          Source: the Profit and Loss lines on file for each month. Costs and expenses are Cost of Goods Sold plus Expenses. Other income and
          other expenses are in net income only.
        </p>
      </details>
    </figure>
  );
}
