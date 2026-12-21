import { cn } from "@/lib/utils";

/**
 * The four semantic tones plus a neutral one. Colors always mean the same thing:
 *   ok   reconciled, matched, high confidence, verified
 *   warn held, medium confidence, upcoming deadlines
 *   bad  variances, missing lines, overdue, feed errors, commingling
 *   ai   Claude insights, suggested rules, Claude for Chrome batches
 *   idle not started, informational
 */
export type Tone = "ok" | "warn" | "bad" | "ai" | "idle";

export const TONE: Record<Tone, { soft: string; text: string; dot: string; solid: string; line: string }> = {
  ok: { soft: "bg-ok-soft", text: "text-ok", dot: "bg-ok", solid: "bg-ok text-white dark:text-slate-950", line: "border-ok-line" },
  warn: { soft: "bg-warn-soft", text: "text-warn", dot: "bg-warn", solid: "bg-warn text-white dark:text-slate-950", line: "border-warn-line" },
  bad: { soft: "bg-bad-soft", text: "text-bad", dot: "bg-bad", solid: "bg-bad text-white dark:text-slate-950", line: "border-bad-line" },
  ai: { soft: "bg-ai-soft", text: "text-ai", dot: "bg-ai", solid: "bg-ai text-white dark:text-slate-950", line: "border-ai-line" },
  idle: { soft: "bg-idle-soft", text: "text-idle", dot: "bg-idle", solid: "bg-idle text-white dark:text-slate-950", line: "border-idle-line" },
};

export function Pill({
  tone = "idle",
  solid = false,
  dot = false,
  className,
  children,
  ...props
}: React.ComponentProps<"span"> & { tone?: Tone; solid?: boolean; dot?: boolean }) {
  const t = TONE[tone];
  return (
    <span
      data-tone={tone}
      className={cn(
        "inline-flex h-5.5 items-center gap-1.5 rounded-full border px-2 text-[11px] leading-none font-semibold whitespace-nowrap",
        solid ? cn(t.solid, "border-transparent") : cn(t.soft, t.text, t.line),
        className,
      )}
      {...props}
    >
      {dot ? <span className={cn("size-1.5 rounded-full", solid ? "bg-current" : t.dot)} /> : null}
      {children}
    </span>
  );
}

/** A tinted panel for callouts: a variance, a Claude suggestion, a held item. */
export function Callout({
  tone = "idle",
  title,
  icon,
  className,
  children,
}: {
  tone?: Tone;
  title?: React.ReactNode;
  icon?: React.ReactNode;
  className?: string;
  children?: React.ReactNode;
}) {
  const t = TONE[tone];
  return (
    <div className={cn("flex gap-3 rounded-lg border p-3 text-sm", t.soft, t.line, className)}>
      {icon ? <div className={cn("mt-0.5 shrink-0 [&_svg]:size-4", t.text)}>{icon}</div> : null}
      <div className="min-w-0 flex-1">
        {title ? <div className={cn("font-semibold", t.text)}>{title}</div> : null}
        {children ? <div className="text-foreground/80">{children}</div> : null}
      </div>
    </div>
  );
}
