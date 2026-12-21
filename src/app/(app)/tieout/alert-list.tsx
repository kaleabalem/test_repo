"use client";

import { ArrowRight, Check, CheckCheck } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { Money } from "@/components/app/money";
import { Pill, TONE, type Tone } from "@/components/app/pill";
import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

import { acknowledgeAlertAction, resolveAlertAction } from "./actions";
import { ALERT_KIND_LABEL, SEVERITY_TONE, type AlertView } from "./model";
import { CiteChip } from "./workspace-context";

const SEVERITY_LABEL: Record<AlertView["severity"], string> = { critical: "Critical", warn: "Warning", info: "Note" };
const STATUS_LABEL: Record<AlertView["status"], string> = { open: "Open", acknowledged: "Acknowledged", resolved: "Resolved" };
const STATUS_TONE: Record<AlertView["status"], Tone> = { open: "idle", acknowledged: "idle", resolved: "ok" };

/**
 * Hygiene alerts with their two actions: Acknowledge, and Resolve with a note.
 * An alert is never removed from this list. Resolving it does not change any
 * balance or any unexplained amount.
 */
export function AlertList({ alerts, empty }: { alerts: AlertView[]; empty?: React.ReactNode }) {
  if (alerts.length === 0) {
    return <div className="px-4 py-6 text-sm text-muted-foreground">{empty ?? "No hygiene alerts."}</div>;
  }
  return (
    <ul className="divide-y divide-border">
      {alerts.map((a) => (
        <AlertItem key={a.id} alert={a} />
      ))}
    </ul>
  );
}

function AlertItem({ alert }: { alert: AlertView }) {
  const { pending, run } = useAction();
  const [resolving, setResolving] = useState(false);
  const [note, setNote] = useState("");
  const resolved = alert.status === "resolved";
  const tone = resolved ? "idle" : SEVERITY_TONE[alert.severity];
  const noteId = `resolve-note-${alert.id}`;

  return (
    <li data-alert-kind={alert.kind} data-alert-status={alert.status} className={cn("relative px-4 py-3 pl-5", resolved && "bg-muted/30")}>
      <span aria-hidden className={cn("absolute inset-y-3 left-0 w-1 rounded-r", TONE[tone].dot)} />
      <div className="flex flex-wrap items-center gap-1.5">
        <Pill tone={tone} dot>
          {SEVERITY_LABEL[alert.severity]}
        </Pill>
        <span className="text-xs font-medium text-muted-foreground">{ALERT_KIND_LABEL[alert.kind]}</span>
        <Pill tone={STATUS_TONE[alert.status]} className="ml-auto" data-testid="alert-status">
          {STATUS_LABEL[alert.status]}
        </Pill>
      </div>

      <div className={cn("mt-1.5 text-sm font-semibold text-pretty", resolved && "text-muted-foreground")}>{alert.title}</div>
      {alert.context ? <div className="mt-0.5 text-xs text-muted-foreground">{alert.context}</div> : null}
      {alert.otherMonth ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <Pill tone="warn">{alert.otherMonth}: earlier closed month</Pill>
          <span>Shown here because a change to a closed month carries into this one.</span>
        </div>
      ) : null}
      <p className="mt-1.5 text-sm text-pretty text-foreground/80">{alert.detail}</p>

      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground">
        {alert.amount_cents !== null ? (
          <span>
            Amount <Money cents={alert.amount_cents} symbol className="font-semibold text-foreground" />
          </span>
        ) : null}
        <span>Raised {alert.raised}</span>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <span className="text-xs text-muted-foreground">Cites</span>
        {alert.cites.length > 0 ? (
          alert.cites.map((c) => <CiteChip key={c.label} label={c.label} rowKey={c.rowKey} />)
        ) : (
          <span className="text-xs text-muted-foreground">
            {alert.kind === "closed_period_drift"
              ? "the closed month's QBO register as a whole. No row reference is attached to this alert."
              : alert.kind === "feed_error"
                ? "the bank feed connection, not a row."
                : "no row reference is attached to this alert."}
          </span>
        )}
      </div>

      {resolved && alert.resolved_note ? (
        <div className="mt-2 rounded-md border border-ok-line bg-ok-soft px-2.5 py-1.5 text-xs text-foreground/80">
          <span className="font-semibold text-ok">Resolved.</span> {alert.resolved_note}
        </div>
      ) : null}

      {resolving ? (
        <form
          className="mt-3 space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            run(() => resolveAlertAction(alert.id, note), {
              onDone: () => {
                setResolving(false);
                setNote("");
              },
            });
          }}
        >
          <Label htmlFor={noteId} className="text-xs">
            How was this resolved? (required)
          </Label>
          <Textarea
            id={noteId}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="What you found and what was done about it at the source."
            rows={2}
            required
            autoFocus
          />
          <div className="flex items-center gap-2">
            <Button type="submit" size="sm" disabled={pending || note.trim().length < 3}>
              <CheckCheck data-icon="inline-start" />
              {pending ? "Saving..." : "Save and resolve"}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => setResolving(false)}>
              Cancel
            </Button>
            <span className="text-xs text-muted-foreground">The alert stays on file.</span>
          </div>
        </form>
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {alert.status === "open" ? (
            <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => acknowledgeAlertAction(alert.id))}>
              <Check data-icon="inline-start" />
              Acknowledge
            </Button>
          ) : null}
          {!resolved ? (
            <Button size="sm" variant="outline" disabled={pending} onClick={() => setResolving(true)}>
              <CheckCheck data-icon="inline-start" />
              Resolve
            </Button>
          ) : null}
          {alert.href ? (
            <Link
              href={alert.href}
              className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              Open tie-out <ArrowRight className="size-3" />
            </Link>
          ) : null}
        </div>
      )}
    </li>
  );
}
