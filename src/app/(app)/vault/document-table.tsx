"use client";

import { ChevronDown, ChevronRight, Download, PencilLine, ShieldCheck, Sparkles } from "lucide-react";
import { Fragment, useState } from "react";
import { toast } from "sonner";

import { Mask, Money } from "@/components/app/money";
import { Pill } from "@/components/app/pill";
import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { formatUsd, plural } from "@/lib/format";
import { cn } from "@/lib/utils";

import { markReviewedAction, startExtractionAction } from "./actions";
import { BalancesDialog, type BalancesTarget } from "./balances-dialog";
import { JobProgress, type JobState } from "./job-progress";
import { STATUS_VIEW, type DocView } from "./model";

const COLUMNS = 7;

/** Fetch the stored file and hand it to the browser. A missing file shows the server's message instead of a broken page. */
async function download(id: string, fileName: string): Promise<void> {
  try {
    const res = await fetch(`/api/documents/${id}`);
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      toast.error(body?.error ?? `"${fileName}" could not be downloaded.`);
      return;
    }
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  } catch {
    toast.error(`"${fileName}" could not be downloaded. Check the connection and try again.`);
  }
}

export function DocumentTable({ rows }: { rows: DocView[] }) {
  const { pending, run } = useAction();
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [balances, setBalances] = useState<BalancesTarget | null>(null);
  const [started, setStarted] = useState<Record<string, JobState>>({});
  const [downloading, setDownloading] = useState<string | null>(null);

  const toggle = (id: string) =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <>
      {/* relative: keeps the screen-reader-only header inside the scroll area, so the page itself never scrolls sideways. */}
      <div className="relative overflow-x-auto">
        <table className="w-full min-w-[980px] text-sm">
          <thead>
            <tr className="border-b border-border text-left text-xs text-muted-foreground">
              <th className="py-2 pr-2 pl-4 font-medium">File</th>
              <th className="px-2 py-2 font-medium">Entity and account</th>
              <th className="px-2 py-2 font-medium">Month</th>
              <th className="px-2 py-2 font-medium">Uploaded</th>
              <th className="px-2 py-2 font-medium">Status</th>
              <th className="px-2 py-2 font-medium">What was read</th>
              <th className="py-2 pr-4 pl-2 text-right font-medium">
                <span className="sr-only">Download</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const status = STATUS_VIEW[row.status];
              const s = row.summary;
              const expanded = open.has(row.id);
              const job = started[row.id] ?? row.job;
              const jobOpen = job !== null && job !== undefined && job.status !== "done";
              const hasFigures = s.opening_cents !== null || s.ending_cents !== null;
              const hasActions = (row.can.balances && row.balances) || (row.can.extract && !started[row.id]) || row.can.review;
              return (
                <Fragment key={row.id}>
                  <tr className={cn("border-b border-border align-top transition-colors hover:bg-muted/40", expanded && "border-b-0 bg-muted/40")} data-document-id={row.id} data-parse-status={row.status}>
                    <td className="max-w-[260px] py-2.5 pr-2 pl-4">
                      <div className="truncate font-medium" title={row.fileName}>
                        {row.fileName}
                      </div>
                      <div className="truncate text-xs text-muted-foreground">
                        {row.typeLabel}
                        {row.sizeText ? (
                          <>
                            , <span className="num">{row.sizeText}</span>
                          </>
                        ) : null}
                      </div>
                    </td>
                    <td className="px-2 py-2.5 text-[13px]">
                      <div className="flex flex-wrap items-center gap-1.5 whitespace-nowrap">
                        <span>{row.entityName}</span>
                        {row.entityExcluded ? <Pill tone="idle">Excluded</Pill> : null}
                      </div>
                      {row.accountName ? (
                        <div className="text-xs whitespace-nowrap text-muted-foreground">
                          {row.accountName} <Mask last4={row.accountMask} className="text-xs" />
                        </div>
                      ) : null}
                    </td>
                    <td className={cn("num px-2 py-2.5 text-[13px] whitespace-nowrap", !row.period && "text-muted-foreground")}>{row.periodText}</td>
                    <td className="px-2 py-2.5 text-[13px]">
                      <div className="whitespace-nowrap">{row.uploadedBy}</div>
                      <div className="num text-xs whitespace-nowrap text-muted-foreground">{row.uploadedText}</div>
                    </td>
                    <td className="px-2 py-2.5">
                      <div className="flex flex-col items-start gap-1">
                        <Pill tone={status.tone} dot title={status.title}>
                          {status.label}
                        </Pill>
                        {row.superseded ? (
                          <Pill tone="idle" title="A later upload replaced the rows read from this file. The file itself is kept.">
                            Replaced
                          </Pill>
                        ) : null}
                        {row.aside ? (
                          <Pill tone="idle" title="Another statement is on file for this account and month. This file is kept and nothing is read from it.">
                            Not in use
                          </Pill>
                        ) : null}
                      </div>
                    </td>
                    <td className="min-w-[250px] px-2 py-2.5 text-[13px]">
                      {s.count || s.parser ? (
                        <div>
                          {s.count ? <span className="num">{s.count}</span> : null}
                          {s.count && s.parser ? <span className="text-muted-foreground">, </span> : null}
                          {s.parser ? <span className="text-muted-foreground">{s.parser}</span> : null}
                        </div>
                      ) : null}
                      {hasFigures ? (
                        <div className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                          {s.opening_cents !== null ? (
                            <span className="whitespace-nowrap">
                              Opening <Money cents={s.opening_cents} className="text-foreground" />
                            </span>
                          ) : null}
                          {s.ending_cents !== null ? (
                            <span className="whitespace-nowrap">
                              {s.endingLabel} <Money cents={s.ending_cents} className="text-foreground" />
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                      {s.asOf ? <div className="text-xs text-muted-foreground">{s.asOf}</div> : null}
                      {s.extra ? <div className="text-xs text-muted-foreground">{s.extra}</div> : null}
                      {s.foot || row.notes.length > 0 ? (
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          {s.foot ? (
                            <Pill tone={s.foot.tone} title={s.foot.tone === "idle" ? "No opening and ending balance to foot the lines against." : "Opening balance plus the lines, compared with the ending balance."}>
                              {s.foot.label}
                              {s.foot.tone === "bad" && s.foot.variance_cents !== null ? <span className="num">: variance {formatUsd(s.foot.variance_cents)}</span> : null}
                            </Pill>
                          ) : null}
                          {row.notes.length > 0 ? (
                            <button
                              type="button"
                              onClick={() => toggle(row.id)}
                              aria-expanded={expanded}
                              aria-controls={`notes-${row.id}`}
                              className="inline-flex h-5.5 items-center gap-1 rounded-full border border-warn-line bg-warn-soft px-2 text-[11px] leading-none font-semibold whitespace-nowrap text-warn focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                            >
                              {expanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
                              {plural(row.notes.length, "item")} to check
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                      {row.error ? <p className="mt-1 max-w-sm text-xs text-bad">{row.error}</p> : null}
                      {!s.count && !s.parser && !hasFigures && !s.extra && !row.error && row.notes.length === 0 && !jobOpen ? (
                        <span className="text-xs text-muted-foreground">{row.aside ? "Stored. Another statement is on file for this month, so nothing is read from this one." : row.status === "pending" ? "Stored. Not read yet." : "Nothing is read from this file."}</span>
                      ) : null}
                      {jobOpen && job ? <JobProgress className="mt-2 max-w-sm" initial={job} autoStart={started[row.id] !== undefined} /> : null}
                      {hasActions ? (
                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                          {row.can.balances && row.balances ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="bg-card"
                              onClick={() => setBalances({ documentId: row.id, fileName: row.fileName, label: row.balances!.label, isCard: row.balances!.isCard, defaultEndDate: row.balances!.defaultEndDate })}
                            >
                              <PencilLine /> Enter balances
                            </Button>
                          ) : null}
                          {row.can.extract && !started[row.id] ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="bg-card"
                              disabled={pending}
                              onClick={() =>
                                run(() => startExtractionAction(row.id), {
                                  onDone: (data) => {
                                    if (data?.job) setStarted((cur) => ({ ...cur, [row.id]: data.job as JobState }));
                                  },
                                })
                              }
                            >
                              <Sparkles /> Read with Claude
                            </Button>
                          ) : null}
                          {row.can.review ? (
                            <Button type="button" variant="outline" size="sm" className="bg-card" disabled={pending} onClick={() => run(() => markReviewedAction(row.id))}>
                              <ShieldCheck /> Mark reviewed
                            </Button>
                          ) : null}
                        </div>
                      ) : null}
                    </td>
                    <td className="py-2.5 pr-4 pl-2 text-right">
                      <Button
                        type="button"
                        variant="outline"
                        size="icon-sm"
                        className="bg-card"
                        disabled={downloading === row.id}
                        onClick={async () => {
                          setDownloading(row.id);
                          await download(row.id, row.fileName);
                          setDownloading(null);
                        }}
                        aria-label={`Download ${row.fileName}`}
                        title="Download the stored file"
                      >
                        <Download />
                      </Button>
                    </td>
                  </tr>
                  {expanded ? (
                    <tr className="border-b border-border bg-muted/40" id={`notes-${row.id}`}>
                      <td colSpan={COLUMNS} className="px-4 pt-0 pb-3">
                        <div className="rounded-lg border border-border bg-card p-3">
                          <div className="mb-1.5 text-xs font-semibold">Check these against {row.fileName}</div>
                          <ul className="space-y-1.5 text-[13px]">
                            {row.notes.map((n, i) => (
                              <li key={i} className="flex gap-3">
                                <span className="num w-16 shrink-0 text-xs leading-5 text-muted-foreground">{n.where}</span>
                                <span className="min-w-0 leading-5">{n.note}</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      <BalancesDialog target={balances} onClose={() => setBalances(null)} />
    </>
  );
}
