"use client";

import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis, type TooltipContentProps } from "recharts";

import { monthShort, periodLabel, plural } from "@/lib/format";
import { formatCost } from "@/lib/llm/pricing";

import type { MonthCostPoint } from "./usage";

interface Point {
  period: string;
  /** Dollars, for the axis. The tooltip formats the exact micros. */
  cost: number;
  cost_micros: number;
  calls: number;
}

function CostTooltip({ active, payload }: TooltipContentProps) {
  const point = payload?.[0]?.payload as Point | undefined;
  if (!active || !point) return null;
  return (
    <div className="rounded-lg border border-border bg-popover px-3 py-2 text-xs shadow-md">
      <div className="font-medium text-foreground">{periodLabel(point.period, { long: true })}</div>
      <div className="mt-1 flex items-baseline gap-2">
        <span className="num text-sm font-semibold text-foreground">{formatCost(point.cost_micros)}</span>
        <span className="text-muted-foreground">{plural(point.calls, "call")}</span>
      </div>
    </div>
  );
}

/**
 * Claude cost by close month. One series, so one color: indigo, the tone the
 * app uses for everything Claude. The table beside it carries the exact figures.
 */
export function UsageChart({ data }: { data: MonthCostPoint[] }) {
  const points: Point[] = data.map((d) => ({ ...d, cost: d.cost_micros / 1_000_000 }));
  const max = Math.max(...points.map((p) => p.cost), 0);
  const spansYears = new Set(points.map((p) => p.period.slice(0, 4))).size > 1;

  return (
    <div
      role="img"
      aria-label={`Claude cost by close month: ${points.map((p) => `${periodLabel(p.period)} ${formatCost(p.cost_micros)}`).join(", ")}`}
      className="h-52 w-full"
    >
      <ResponsiveContainer width="100%" height="100%" initialDimension={{ width: 320, height: 208 }}>
        <BarChart data={points} margin={{ top: 8, right: 4, bottom: 0, left: 0 }} barCategoryGap="28%">
          <CartesianGrid vertical={false} stroke="var(--border)" />
          <XAxis
            dataKey="period"
            tickFormatter={(p: string) => (spansYears && p.endsWith("-01") ? periodLabel(p) : monthShort(p))}
            tickLine={false}
            axisLine={{ stroke: "var(--input)" }}
            tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
            tickMargin={6}
            interval={0}
          />
          <YAxis
            width={44}
            tickFormatter={(v: number) => (max < 5 ? `$${v.toFixed(2)}` : `$${Math.round(v)}`)}
            tickLine={false}
            axisLine={false}
            tick={{ fill: "var(--muted-foreground)", fontSize: 11, fontFamily: "var(--font-mono)" }}
            tickCount={4}
            domain={[0, max === 0 ? 1 : "auto"]}
          />
          <Tooltip content={CostTooltip} cursor={{ fill: "var(--accent)", opacity: 0.6 }} isAnimationActive={false} />
          <Bar dataKey="cost" name="Cost" fill="var(--ai)" radius={[4, 4, 0, 0]} maxBarSize={30} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
