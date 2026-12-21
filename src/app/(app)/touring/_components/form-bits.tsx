"use client";

import { Label } from "@/components/ui/label";
import { toCents } from "@/lib/format";
import { cn } from "@/lib/utils";

/** A labelled form control with an optional hint underneath. */
export function Field({
  label,
  htmlFor,
  hint,
  className,
  children,
}: {
  label: React.ReactNode;
  htmlFor?: string;
  hint?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={cn("grid min-w-0 content-start gap-1.5", className)}>
      <Label htmlFor={htmlFor} className="text-xs text-muted-foreground">
        {label}
      </Label>
      {children}
      {hint ? <p className="text-[11px] leading-snug text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

/** A native select styled like the text inputs. Works with the keyboard and on phones without extra code. */
export function NativeSelect({ className, children, ...props }: React.ComponentProps<"select">) {
  return (
    <select
      className={cn(
        "h-8 w-full min-w-0 rounded-lg border border-input bg-transparent px-2 text-base outline-none transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 md:text-sm dark:bg-input/30",
        className,
      )}
      {...props}
    >
      {children}
    </select>
  );
}

/** Money typed by the CPA ("1,234.56") as integer cents, or null when it is not a number. Blank is zero. */
export function centsFromInput(text: string): number | null {
  if (!text.trim()) return 0;
  return toCents(text);
}

/** Integer cents as the plain decimal a money input shows. */
export function centsToInput(cents: number | null | undefined): string {
  if (cents === null || cents === undefined || cents === 0) return "";
  const abs = Math.abs(cents);
  return `${cents < 0 ? "-" : ""}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}
