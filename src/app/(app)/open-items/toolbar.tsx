"use client";

import { CircleCheck, Download, FileSpreadsheet, Lock, Mail, Paperclip, Send, TriangleAlert, Upload } from "lucide-react";
import { useRouter } from "next/navigation";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { Callout, Pill, type Tone } from "@/components/app/pill";
import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { AnswerMatch, MatchOutcome } from "@/lib/engine/open-items";
import { plural } from "@/lib/format";
import type { ImportPreview } from "@/lib/services/open-items";
import { cn } from "@/lib/utils";

import { applyImportAction, previewImportAction, sendOpenItemsAction } from "./actions";
import type { ClientSectionView, SendReceipt } from "./types";

/** Export, import and email for one client. A workbook or an email never covers more than one client. */
export function Toolbar({ section }: { section: ClientSectionView }) {
  const router = useRouter();
  const [downloading, setDownloading] = useState(false);
  const [dialog, setDialog] = useState<"import" | "email" | null>(null);
  const { client, outgoing } = section;
  const nothing = outgoing.count === 0;

  async function download() {
    setDownloading(true);
    try {
      const res = await fetch(`/api/export/open-items?client=${encodeURIComponent(client.id)}`, { method: "POST" });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        toast.error(body?.error ?? "The workbook could not be built.");
        return;
      }
      const name = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1] ?? section.email.attachment;
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast.success(`${name} downloaded. Items stay unsent until you email it or mark it as sent.`);
      router.refresh();
    } catch {
      toast.error("The workbook could not be downloaded. Check your connection and try again.");
    } finally {
      setDownloading(false);
    }
  }

  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between" data-toolbar={client.code}>
      <p className="text-xs text-muted-foreground" data-outgoing={outgoing.count}>
        {nothing ? (
          "No draft or open items to send."
        ) : (
          <>
            Next workbook: <span className="font-medium text-foreground">{plural(outgoing.count, "item")}</span>
            {outgoing.fresh > 0 && outgoing.carried > 0
              ? ` (${outgoing.fresh} new, ${outgoing.carried} already asked)`
              : outgoing.fresh > 0
                ? " (all new)"
                : " (all already asked)"}
            .
          </>
        )}
        {outgoing.excludedEntity > 0 ? ` ${plural(outgoing.excludedEntity, "item")} on an excluded entity left out.` : ""}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" disabled={nothing || downloading} onClick={download} data-action="export">
          <Download /> {downloading ? "Building..." : "Export .xlsx"}
        </Button>
        <Button variant="outline" size="sm" onClick={() => setDialog("import")} data-action="import">
          <Upload /> Import client responses
        </Button>
        <Button size="sm" disabled={nothing} onClick={() => setDialog("email")} data-action="email">
          <Mail /> Email to client
        </Button>
      </div>
      {dialog === "import" ? <ImportDialog section={section} onClose={() => setDialog(null)} /> : null}
      {dialog === "email" ? <EmailDialog section={section} onClose={() => setDialog(null)} /> : null}
    </div>
  );
}

// ---------------------------------------------------------------- import

const OUTCOME: Record<MatchOutcome, { label: string; tone: Tone }> = {
  new: { label: "New answer", tone: "ok" },
  conflict: { label: "Differs from answer on file", tone: "warn" },
  unchanged: { label: "Already on file", tone: "idle" },
  unknown: { label: "Unknown number", tone: "bad" },
  inactive: { label: "Not applied", tone: "idle" },
};

const selectable = (m: AnswerMatch) => (m.outcome === "new" || m.outcome === "conflict") && m.question_id !== null;

function ImportDialog({ section, onClose }: { section: ClientSectionView; onClose: () => void }) {
  const { pending, run } = useAction();
  const fileRef = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());

  function read(file: File | undefined) {
    if (!file) return;
    setError(null);
    setPreview(null);
    const form = new FormData();
    form.set("clientId", section.client.id);
    form.set("file", file);
    run(() => previewImportAction(form), {
      silent: true,
      onDone: (data) => {
        if (!data) return;
        setPreview(data);
        // New answers are ticked. A conflict replaces an answer on file, so the CPA ticks it on purpose.
        setPicked(new Set(data.matches.filter((m) => m.outcome === "new" && m.question_id).map((m) => m.question_id!)));
      },
      onError: (message) => setError(message),
    });
  }

  const chosen = useMemo(() => (preview ? preview.matches.filter((m) => m.question_id && picked.has(m.question_id)) : []), [preview, picked]);
  const replacing = chosen.filter((m) => m.outcome === "conflict").length;
  const holds = chosen.reduce((s, m) => s + m.hold_count, 0);

  function toggle(id: string, on: boolean) {
    setPicked((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function apply() {
    if (!preview || chosen.length === 0) return;
    run(
      () =>
        applyImportAction({
          clientId: section.client.id,
          fileName: preview.file_name,
          sha256: preview.sha256,
          items: chosen.map((m) => ({ question_id: m.question_id!, answer: m.answer })),
        }),
      { onDone: onClose },
    );
  }

  return (
    <Dialog open onOpenChange={(o) => (o ? null : onClose())}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-3xl" data-dialog="import">
        <DialogHeader>
          <DialogTitle>Import client responses</DialogTitle>
          <DialogDescription>
            Upload the workbook {section.client.name} sent back. You see every answer before anything is saved.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileRef}
              type="file"
              accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              className="sr-only"
              data-import-file
              onChange={(e) => {
                read(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
            <Button variant="outline" size="sm" disabled={pending} onClick={() => fileRef.current?.click()}>
              <FileSpreadsheet /> {preview ? "Choose another file" : "Choose .xlsx file"}
            </Button>
            {pending && !preview ? <span className="text-xs text-muted-foreground">Reading the workbook...</span> : null}
            {preview ? (
              <span className="num min-w-0 truncate text-xs text-muted-foreground" data-import-name>
                {preview.file_name}
              </span>
            ) : null}
          </div>

          {error ? (
            <Callout tone="bad" icon={<TriangleAlert />} title="This file was not imported">
              {error}
            </Callout>
          ) : null}

          {preview ? (
            <>
              {preview.warnings.length > 0 ? (
                <Callout tone="warn" icon={<TriangleAlert />} title="Check before applying">
                  <ul className="list-disc space-y-0.5 pl-4">
                    {preview.warnings.map((w) => (
                      <li key={w}>{w}</li>
                    ))}
                  </ul>
                </Callout>
              ) : null}

              {preview.matches.length === 0 ? (
                <p className="rounded-lg border border-border px-3 py-6 text-center text-sm text-muted-foreground">
                  The Client Response column is empty. There is nothing to apply.
                </p>
              ) : (
                <div className="overflow-x-auto rounded-lg border border-border" data-import-preview>
                  <table className="w-full min-w-[640px] text-xs">
                    <thead>
                      <tr className="border-b border-border bg-muted/50 text-left text-[11px] text-muted-foreground">
                        <th className="w-8 px-3 py-1.5" />
                        <th className="px-2 py-1.5 font-medium">#</th>
                        <th className="px-2 py-1.5 font-medium">Question</th>
                        <th className="px-2 py-1.5 font-medium">Client response</th>
                        <th className="px-3 py-1.5 font-medium">Result</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {preview.matches.map((m, i) => {
                        const can = selectable(m);
                        const on = can && picked.has(m.question_id!);
                        return (
                          <tr key={`${m.question_no}:${i}`} data-outcome={m.outcome} className={cn(!can && "bg-muted/30")}>
                            <td className="px-3 py-2 align-top">
                              {can ? (
                                <Checkbox
                                  checked={on}
                                  onCheckedChange={(v) => toggle(m.question_id!, v === true)}
                                  aria-label={`Apply the answer to item ${m.question_no}`}
                                />
                              ) : null}
                            </td>
                            <td className="num px-2 py-2 align-top font-semibold text-muted-foreground">{m.question_no}</td>
                            <td className="max-w-[220px] px-2 py-2 align-top text-muted-foreground">
                              {m.question_text ? <span className="line-clamp-3">{m.question_text}</span> : "No client item has this number."}
                            </td>
                            <td className="max-w-[260px] px-2 py-2 align-top">
                              <p className="whitespace-pre-line text-foreground">{m.answer}</p>
                              {m.outcome === "conflict" && m.previous_answer ? (
                                <p className="mt-1 whitespace-pre-line text-muted-foreground">
                                  <span className="font-medium">On file now:</span> {m.previous_answer}
                                </p>
                              ) : null}
                            </td>
                            <td className="px-3 py-2 align-top">
                              <Pill tone={OUTCOME[m.outcome].tone} className="h-5 text-[10px]">
                                {OUTCOME[m.outcome].label}
                              </Pill>
                              {m.note ? <p className="mt-1 max-w-[200px] text-[11px] text-muted-foreground">{m.note}</p> : null}
                              {can && m.hold_count > 0 ? (
                                <p className="mt-1 text-[11px] text-muted-foreground">{plural(m.hold_count, "held line")} linked</p>
                              ) : null}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {chosen.length > 0 ? (
                <p className="text-xs text-muted-foreground">
                  Applying marks {plural(chosen.length, "item")} as answered
                  {replacing > 0 ? ` and replaces ${plural(replacing, "answer")} already on file` : ""}.
                  {holds > 0
                    ? " Held lines waiting on the client go back to the Hold Queue with the answer as support. Nothing is approved or posted."
                    : ""}
                </p>
              ) : null}
            </>
          ) : !error && !pending ? (
            <p className="rounded-lg border border-dashed border-border px-3 py-6 text-center text-sm text-muted-foreground">
              Answers are matched by the number in the # column, so the client can sort or reformat the sheet freely.
            </p>
          ) : null}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button onClick={apply} disabled={pending || chosen.length === 0} data-action="apply-import">
            Apply {plural(chosen.length, "answer")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------- email

function EmailDialog({ section, onClose }: { section: ClientSectionView; onClose: () => void }) {
  const { pending, run } = useAction();
  const draft = section.email;
  const [to, setTo] = useState(draft.to);
  const [cc, setCc] = useState("");
  const [subject, setSubject] = useState(draft.subject);
  const [body, setBody] = useState(draft.body);
  const [receipt, setReceipt] = useState<SendReceipt | null>(null);
  const [error, setError] = useState<string | null>(null);
  const count = section.outgoing.count;

  function send() {
    setError(null);
    run(() => sendOpenItemsAction({ clientId: section.client.id, to, cc, subject, body }), {
      silent: true,
      onDone: (data) => (data ? setReceipt(data) : onClose()),
      onError: (message) => setError(message),
    });
  }

  if (receipt) {
    const simulated = receipt.status === "simulated";
    return (
      <Dialog open onOpenChange={(o) => (o ? null : onClose())}>
        <DialogContent className="sm:max-w-lg" data-dialog="email-receipt">
          <DialogHeader>
            <DialogTitle>{simulated ? "Recorded as a simulated send" : "Email sent"}</DialogTitle>
            <DialogDescription>
              {simulated
                ? "No email provider is configured, so nothing left the app. The send is logged and the items are marked as sent."
                : `The workbook went to ${section.client.name} and the send is logged.`}
            </DialogDescription>
          </DialogHeader>
          <Callout tone={simulated ? "warn" : "ok"} icon={<CircleCheck />} title={`Logged ${receipt.sentAt}`}>
            <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[13px]">
              <dt className="text-muted-foreground">To</dt>
              <dd className="min-w-0 break-all" data-receipt-to>
                {receipt.to.join(", ")}
              </dd>
              {receipt.cc.length > 0 ? (
                <>
                  <dt className="text-muted-foreground">CC</dt>
                  <dd className="min-w-0 break-all">{receipt.cc.join(", ")}</dd>
                </>
              ) : null}
              <dt className="text-muted-foreground">Attachment</dt>
              <dd className="num min-w-0 break-all whitespace-normal">{receipt.fileName}</dd>
              <dt className="text-muted-foreground">Items</dt>
              <dd>{plural(receipt.count, "item")} marked as sent</dd>
              <dt className="text-muted-foreground">Provider</dt>
              <dd>{receipt.provider}</dd>
            </dl>
          </Callout>
          <DialogFooter>
            <Button onClick={onClose} data-action="receipt-done">
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog open onOpenChange={(o) => (o ? null : onClose())}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-2xl" data-dialog="email">
        <DialogHeader>
          <DialogTitle>Email open items to {section.client.name}</DialogTitle>
          <DialogDescription>Review the draft. Nothing is sent until you click Approve and Send.</DialogDescription>
        </DialogHeader>

        <div className="grid gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="oi-to">To</Label>
            <Input id="oi-to" value={to} onChange={(e) => setTo(e.target.value)} placeholder="name@example.com, name@example.com" />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="oi-cc">CC</Label>
            <Input id="oi-cc" value={cc} onChange={(e) => setCc(e.target.value)} placeholder="Optional" />
            {draft.ccSuggestions.filter((s) => !cc.includes(s.email)).length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {draft.ccSuggestions
                  .filter((s) => !cc.includes(s.email))
                  .map((s) => (
                    <Button
                      key={s.email}
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => setCc((v) => (v.trim() ? `${v.trim().replace(/,$/, "")}, ${s.email}` : s.email))}
                    >
                      Add {s.label}
                    </Button>
                  ))}
              </div>
            ) : null}
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="oi-subject">Subject</Label>
            <Input id="oi-subject" value={subject} onChange={(e) => setSubject(e.target.value)} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="oi-body">Body</Label>
            <Textarea id="oi-body" value={body} onChange={(e) => setBody(e.target.value)} className="min-h-56 text-[13px] leading-relaxed" />
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs">
            <Paperclip className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="num min-w-0 font-medium break-all whitespace-normal" data-attachment>
              {draft.attachment}
            </span>
            <span className="text-muted-foreground">
              {plural(count, "item")}
              {section.outgoing.fresh > 0 && section.outgoing.carried > 0 ? `: ${section.outgoing.fresh} new, ${section.outgoing.carried} already asked` : ""}
            </span>
          </div>
          <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
            <Lock className="mt-0.5 size-3 shrink-0" />
            <span>
              The workbook carries client-facing items only. Internal CPA notes and context never leave the app. Email provider:{" "}
              <span className="font-medium text-foreground/80" data-provider>
                {draft.provider}
              </span>
              .
            </span>
          </p>

          {error ? (
            <Callout tone="bad" icon={<TriangleAlert />} title="Not sent">
              {error}
            </Callout>
          ) : null}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button onClick={send} disabled={pending || !to.trim() || !subject.trim() || !body.trim()} data-action="approve-send">
            <Send /> {pending ? "Sending..." : "Approve and Send"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
