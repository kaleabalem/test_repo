"use client";

import { useState } from "react";

import { Pill, type Tone } from "@/components/app/pill";
import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { plural } from "@/lib/format";

import { markExportSentAction } from "./actions";
import type { HistoryRow } from "./types";

const STATE: Record<HistoryRow["state"], { label: string; tone: Tone }> = {
  not_sent: { label: "Downloaded, not sent", tone: "idle" },
  sent_manually: { label: "Sent outside the app", tone: "ok" },
  emailed: { label: "Emailed", tone: "ok" },
  simulated: { label: "Simulated send", tone: "warn" },
  failed: { label: "Failed", tone: "bad" },
};

/** Past workbooks and emails for one client, newest first. */
export function History({ rows, defaultTo }: { rows: HistoryRow[]; defaultTo: string }) {
  const [marking, setMarking] = useState<HistoryRow | null>(null);
  const [all, setAll] = useState(false);
  const shown = all ? rows : rows.slice(0, 6);

  if (rows.length === 0) {
    return <p className="px-4 py-6 text-center text-sm text-muted-foreground">No workbook has been exported or emailed yet.</p>;
  }

  return (
    <>
      <div className="overflow-x-auto" data-history>
        <table className="w-full min-w-[720px] text-xs">
          <thead>
            <tr className="border-b border-border text-left text-[11px] text-muted-foreground">
              <th className="px-4 py-2 font-medium">When</th>
              <th className="px-3 py-2 font-medium">Workbook</th>
              <th className="px-3 py-2 text-right font-medium">Items</th>
              <th className="px-3 py-2 font-medium">Status</th>
              <th className="px-3 py-2 font-medium">Recipients</th>
              <th className="px-3 py-2 font-medium">By</th>
              <th className="px-4 py-2" />
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {shown.map((r) => (
              <tr key={r.key} data-history-state={r.state}>
                <td className="num px-4 py-2 align-top whitespace-nowrap text-muted-foreground">{r.at}</td>
                <td className="px-3 py-2 align-top">
                  <span className="num">{r.fileName ?? "No attachment"}</span>
                  {r.subject ? <span className="mt-0.5 block text-[11px] text-muted-foreground">{r.subject}</span> : null}
                  {r.error ? <span className="mt-0.5 block text-[11px] text-bad">{r.error}</span> : null}
                </td>
                <td className="num px-3 py-2 text-right align-top">{r.items ?? ""}</td>
                <td className="px-3 py-2 align-top">
                  <Pill tone={STATE[r.state].tone} className="h-5 text-[10px]">
                    {STATE[r.state].label}
                  </Pill>
                </td>
                <td className="px-3 py-2 align-top text-muted-foreground">
                  {r.recipients.map((e) => (
                    <span key={e} className="block whitespace-nowrap">
                      {e}
                    </span>
                  ))}
                  {r.cc.map((e) => (
                    <span key={`cc:${e}`} className="block whitespace-nowrap">
                      cc {e}
                    </span>
                  ))}
                </td>
                <td className="px-3 py-2 align-top whitespace-nowrap text-muted-foreground">{r.by}</td>
                <td className="px-4 py-2 text-right align-top">
                  {r.state === "not_sent" && r.exportId ? (
                    <Button variant="outline" size="xs" onClick={() => setMarking(r)} data-action="mark-sent">
                      Mark as sent manually
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > shown.length || all ? (
        <div className="border-t border-border px-4 py-2">
          <Button variant="ghost" size="xs" onClick={() => setAll((v) => !v)}>
            {all ? "Show fewer" : `Show all ${rows.length}`}
          </Button>
        </div>
      ) : null}
      {marking ? <MarkSentDialog row={marking} defaultTo={defaultTo} onClose={() => setMarking(null)} /> : null}
    </>
  );
}

function MarkSentDialog({ row, defaultTo, onClose }: { row: HistoryRow; defaultTo: string; onClose: () => void }) {
  const { pending, run } = useAction();
  const [sentTo, setSentTo] = useState(defaultTo);
  return (
    <Dialog open onOpenChange={(o) => (o ? null : onClose())}>
      <DialogContent className="sm:max-w-lg" data-dialog="mark-sent">
        <DialogHeader>
          <DialogTitle>Mark this workbook as sent</DialogTitle>
          <DialogDescription>
            Confirm that you sent <span className="num">{row.fileName}</span> to the client yourself, outside the app.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="oi-sent-to">Sent to (optional)</Label>
            <Input id="oi-sent-to" value={sentTo} onChange={(e) => setSentTo(e.target.value)} placeholder="name@example.com" />
          </div>
          <p className="text-xs text-muted-foreground">
            {row.items !== null ? `${plural(row.items, "item")} in this workbook` : "The items in this workbook"} that are still draft or open
            will show as sent today. No email is sent by this step.
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button
            disabled={pending}
            onClick={() => run(() => markExportSentAction({ exportId: row.exportId!, sentTo }), { onDone: onClose })}
            data-action="confirm-mark-sent"
          >
            Mark as sent
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
