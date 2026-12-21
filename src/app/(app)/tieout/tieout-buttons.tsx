"use client";

import { History, ListChecks, Play } from "lucide-react";
import { toast } from "sonner";

import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { plural } from "@/lib/format";

import { checkDriftAction, runAllReadyAction, runTieoutAction } from "./actions";
import { runSentence } from "./model";

type ButtonProps = Pick<React.ComponentProps<typeof Button>, "variant" | "size" | "className">;

/**
 * Runs the tie-out for one account and month and reports the counts. The toast
 * is a warning whenever an unexplained amount remains, never a success.
 */
export function RunTieoutButton({
  accountPeriodId,
  label = "Run tie-out",
  accountLabel,
  variant = "default",
  size = "default",
  className,
}: { accountPeriodId: string; label?: string; accountLabel?: string } & ButtonProps) {
  const { pending, run } = useAction();
  return (
    <Button
      variant={variant}
      size={size}
      className={className}
      disabled={pending}
      aria-label={accountLabel ? `${label} for ${accountLabel}` : undefined}
      onClick={() =>
        run(() => runTieoutAction(accountPeriodId), {
          silent: true,
          onDone: (data) => {
            if (!data) return;
            const text = runSentence(data);
            if (data.unexplained_cents === 0) toast.success(text);
            else toast.warning(text);
          },
        })
      }
    >
      <Play data-icon="inline-start" />
      {pending ? "Running..." : label}
    </Button>
  );
}

export function RunAllReadyButton({ ready }: { ready: number }) {
  const { pending, run } = useAction();
  return (
    <Button
      variant="outline"
      disabled={pending || ready === 0}
      title={ready === 0 ? "No account has both a statement and a QBO balance waiting for a tie-out." : `Runs ${plural(ready, "account")}, one at a time.`}
      onClick={() => run(() => runAllReadyAction())}
    >
      <ListChecks data-icon="inline-start" />
      {pending ? "Running..." : "Run all that are ready"}
      {ready > 0 && !pending ? <span className="num text-muted-foreground">{ready}</span> : null}
    </Button>
  );
}

/** Compares every verified month against the QBO register on file today. */
export function CheckDriftButton() {
  const { pending, run } = useAction();
  return (
    <Button
      variant="outline"
      disabled={pending}
      onClick={() =>
        run(() => checkDriftAction(), {
          silent: true,
          onDone: (data) => {
            if (!data) return;
            if (data.drifted > 0) {
              toast.warning(data.summary, {
                description: data.months.map((m) => `${m.label}${m.raised ? " (new alert)" : ""}`).join("; "),
                duration: 12000,
              });
            } else {
              toast.success(data.summary, { duration: 8000 });
            }
          },
        })
      }
    >
      <History data-icon="inline-start" />
      {pending ? "Checking..." : "Check closed months for changes"}
    </Button>
  );
}
