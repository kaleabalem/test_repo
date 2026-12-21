import { formatMoney } from "@/lib/format";
import { cn } from "@/lib/utils";

/**
 * A dollar figure. Monospace with tabular numerals so columns line up, and
 * negatives in parentheses, the same way they appear in every export.
 */
export function Money({
  cents,
  symbol = false,
  /** Color by sign: negatives coral. Use for variances and net figures, not for ordinary debits. */
  signed = false,
  /** Variance styling: zero is emerald, anything else coral. */
  variance = false,
  blankZero = false,
  currency,
  className,
}: {
  cents: number | null | undefined;
  symbol?: boolean;
  signed?: boolean;
  variance?: boolean;
  blankZero?: boolean;
  currency?: string;
  className?: string;
}) {
  if (cents === null || cents === undefined) return <span className={cn("num text-muted-foreground", className)}>&nbsp;</span>;
  const tone = variance ? (cents === 0 ? "text-ok" : "text-bad") : signed && cents < 0 ? "text-bad" : "";
  return <span className={cn("num", tone, className)}>{formatMoney(cents, { symbol, blankZero, currency })}</span>;
}

/** Masked account identifier: always the last four digits and nothing more. */
export function Mask({ last4, className }: { last4: string | null | undefined; className?: string }) {
  if (!last4) return null;
  return <span className={cn("num text-muted-foreground", className)}>...{last4.slice(-4)}</span>;
}
