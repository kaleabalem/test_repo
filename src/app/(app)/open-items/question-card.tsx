"use client";

import { ArrowUpRight, CheckCheck, CircleCheck, CircleX, Clock, CornerDownRight, History, Lock, Pencil, Replace } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { Money } from "@/components/app/money";
import { Callout, Pill, type Tone } from "@/components/app/pill";
import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import type { HoldStatus, QuestionCategory, QuestionStatus } from "@/lib/db/types";
import { CATEGORY_LABEL, CATEGORY_ORDER, STATUS_LABEL } from "@/lib/engine/open-items";
import { plural } from "@/lib/format";
import { cn } from "@/lib/utils";

import { answerQuestionAction, closeQuestionAction, supersedeQuestionAction, updateQuestionAction } from "./actions";
import type { QuestionView } from "./types";

export const STATUS_TONE: Record<QuestionStatus, Tone> = {
  draft: "idle",
  open: "warn",
  answered: "ok",
  superseded: "idle",
  closed: "idle",
};

const HOLD_STATUS: Record<HoldStatus, { label: string; tone: Tone }> = {
  open: { label: "In Hold Queue", tone: "warn" },
  client_question: { label: "Waiting on client", tone: "warn" },
  internal_question: { label: "Internal question", tone: "idle" },
  approved: { label: "Approved", tone: "ok" },
  batched: { label: "In a batch", tone: "ai" },
  posted: { label: "Posted", tone: "ok" },
  dismissed: { label: "Dismissed", tone: "idle" },
};

const ANSWER_SOURCE: Record<NonNullable<QuestionView["answerSource"]>, string> = {
  excel_import: "from the returned workbook",
  manual: "recorded by hand",
  email: "from an email",
};

type DialogKind = "edit" | "answer" | "supersede" | "close";

export function QuestionCard({ q }: { q: QuestionView }) {
  const [dialog, setDialog] = useState<DialogKind | null>(null);
  const internal = q.audience === "internal";
  const active = q.status === "draft" || q.status === "open";
  const total = q.holds.reduce((s, h) => s + h.amount_cents, 0);

  return (
    <li className="px-4 py-3.5" data-question-no={q.no} data-question-status={q.status} data-audience={q.audience}>
      <div className="flex gap-3">
        <div className="num w-8 shrink-0 pt-px text-sm font-semibold text-muted-foreground">#{q.no}</div>
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-4">
            <p className={cn("text-sm font-medium text-pretty", q.status === "superseded" && "text-muted-foreground")}>{q.text}</p>
            {q.amount_cents !== null ? <Money cents={q.amount_cents} symbol className="shrink-0 pt-px text-sm font-medium" /> : null}
          </div>

          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <Pill tone={STATUS_TONE[q.status]} dot={q.status === "open"} data-status-pill>
              {internal && q.status === "closed" ? "Resolved" : STATUS_LABEL[q.status]}
            </Pill>
            {q.overdue && q.unansweredDays !== null ? (
              <Pill tone="warn" solid title={`Last sent ${q.lastSent}. No answer since.`} data-unanswered>
                <Clock className="size-3" /> Unanswered {plural(q.unansweredDays, "day")}
              </Pill>
            ) : null}
            {internal ? <Pill tone="idle">{CATEGORY_LABEL[q.category]}</Pill> : null}
            <span className="font-medium text-foreground/80">{q.entity}</span>
            {q.period ? <span>{q.period}</span> : null}
            {q.entityExcluded ? (
              <Pill tone="idle" title="This entity is excluded, so its items are shown here but never swept into a workbook or email.">
                Excluded entity, not exported
              </Pill>
            ) : null}
          </div>

          {internal ? (
            <p className="mt-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
              <Lock className="size-3 shrink-0" /> Internal only. Added by {q.createdBy} on {q.createdOn}.
            </p>
          ) : (
            <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground" data-memory>
              {q.timesSent > 0 ? (
                <>
                  <span className="flex items-center gap-1.5 whitespace-nowrap">
                    <History className="size-3 shrink-0" />
                    First sent <span className="num text-foreground/80">{q.firstSent}</span>
                  </span>
                  <span className="whitespace-nowrap">
                    Last sent <span className="num text-foreground/80">{q.lastSent}</span>
                  </span>
                  <span className="whitespace-nowrap" data-times-sent={q.timesSent}>
                    Sent <span className="num text-foreground/80">{q.timesSent}</span> {q.timesSent === 1 ? "time" : "times"}
                  </span>
                </>
              ) : (
                <span className="flex items-center gap-1.5" data-times-sent={0}>
                  <History className="size-3 shrink-0" />
                  {q.status === "draft" ? "Not sent yet. Goes out with the next workbook." : "Never sent to the client."}
                </span>
              )}
              {q.replacesNo !== null ? <span className="whitespace-nowrap">Replaces item #{q.replacesNo}</span> : null}
            </p>
          )}

          {q.status === "superseded" && q.supersededByNo !== null ? (
            <p className="mt-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
              <CornerDownRight className="size-3 shrink-0" /> Replaced by item #{q.supersededByNo}. It will not be asked again.
            </p>
          ) : null}

          {q.answer ? (
            <Callout
              tone="ok"
              icon={<CircleCheck />}
              className="mt-2.5"
              title={`Client answer${q.answeredOn ? `, ${q.answeredOn}` : ""}${q.answerSource ? `, ${ANSWER_SOURCE[q.answerSource]}` : ""}`}
            >
              <p className="whitespace-pre-line" data-answer>
                {q.answer}
              </p>
            </Callout>
          ) : null}

          {q.holds.length > 0 ? (
            <div className="mt-2.5 overflow-x-auto rounded-lg border border-border" data-holds>
              <table className="w-full min-w-[540px] text-xs">
                <thead>
                  <tr className="border-b border-border bg-muted/50 text-left text-[11px] text-muted-foreground">
                    <th className="px-3 py-1.5 font-medium">Date</th>
                    <th className="px-3 py-1.5 font-medium">Bank description</th>
                    <th className="px-3 py-1.5 font-medium">Account</th>
                    <th className="px-3 py-1.5 text-right font-medium">Amount</th>
                    <th className="px-3 py-1.5 font-medium">Hold</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {q.holds.map((h) => (
                    <tr key={h.id} data-hold-status={h.status}>
                      <td className="num px-3 py-1.5 align-top text-muted-foreground">{h.date}</td>
                      <td className="px-3 py-1.5 align-top">
                        <span className="num">{h.description}</span>
                        {h.support ? (
                          <span className="mt-0.5 block text-[11px] text-ok" data-hold-support>
                            {h.support}
                          </span>
                        ) : null}
                      </td>
                      <td className="num px-3 py-1.5 align-top text-muted-foreground">{h.account}</td>
                      <td className="px-3 py-1.5 text-right align-top">
                        <Money cents={h.amount_cents} />
                      </td>
                      <td className="px-3 py-1.5 align-top">
                        <Pill tone={HOLD_STATUS[h.status].tone} className="h-5 text-[10px]">
                          {HOLD_STATUS[h.status].label}
                        </Pill>
                      </td>
                    </tr>
                  ))}
                </tbody>
                {q.holds.length > 1 ? (
                  <tfoot>
                    <tr className="border-t border-border bg-muted/30 font-medium">
                      <td className="px-3 py-1.5" colSpan={3}>
                        Total, {plural(q.holds.length, "line")}
                      </td>
                      <td className="px-3 py-1.5 text-right">
                        <Money cents={total} />
                      </td>
                      <td />
                    </tr>
                  </tfoot>
                ) : null}
              </table>
            </div>
          ) : null}
          {q.missingHolds > 0 ? (
            <p className="mt-1.5 text-xs text-bad">
              {plural(q.missingHolds, "linked line")} could not be shown: missing, or booked to another entity.
            </p>
          ) : null}

          {q.internalContext ? (
            <p className="mt-2 flex gap-1.5 text-xs text-muted-foreground">
              <Lock className="mt-0.5 size-3 shrink-0" />
              <span className="whitespace-pre-line">
                <span className="font-medium text-foreground/70">{internal ? "CPA context" : "CPA context, never exported"}:</span>{" "}
                {q.internalContext}
              </span>
            </p>
          ) : null}

          <div className="mt-2 -ml-2 flex flex-wrap items-center gap-x-0.5 gap-y-1">
            {active ? (
              <Button variant="ghost" size="xs" onClick={() => setDialog("edit")}>
                <Pencil /> Edit
              </Button>
            ) : null}
            {!internal && active ? (
              <Button variant="ghost" size="xs" onClick={() => setDialog("answer")}>
                <CheckCheck /> Mark answered
              </Button>
            ) : null}
            {!internal && q.status === "answered" ? (
              <Button variant="ghost" size="xs" onClick={() => setDialog("answer")}>
                <Pencil /> Edit answer
              </Button>
            ) : null}
            {!internal && active ? (
              <Button variant="ghost" size="xs" onClick={() => setDialog("supersede")}>
                <Replace /> Supersede
              </Button>
            ) : null}
            {active ? (
              <Button variant="ghost" size="xs" onClick={() => setDialog("close")}>
                {internal ? <CheckCheck /> : <CircleX />} {internal ? "Resolve with a note" : "Close"}
              </Button>
            ) : null}
            {q.holds.length > 0 ? (
              <Button asChild variant="ghost" size="xs">
                <Link href="/holds">
                  Open linked holds <ArrowUpRight />
                </Link>
              </Button>
            ) : null}
          </div>
        </div>
      </div>

      {dialog === "edit" ? <EditDialog q={q} onClose={() => setDialog(null)} /> : null}
      {dialog === "answer" ? <AnswerDialog q={q} onClose={() => setDialog(null)} /> : null}
      {dialog === "supersede" ? <SupersedeDialog q={q} onClose={() => setDialog(null)} /> : null}
      {dialog === "close" ? <CloseDialog q={q} onClose={() => setDialog(null)} /> : null}
    </li>
  );
}

function Shell({
  title,
  description,
  onClose,
  children,
  footer,
}: {
  title: string;
  description: React.ReactNode;
  onClose: () => void;
  children: React.ReactNode;
  footer: React.ReactNode;
}) {
  return (
    <Dialog open onOpenChange={(o) => (o ? null : onClose())}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {children}
        <DialogFooter>{footer}</DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function QuestionQuote({ q }: { q: QuestionView }) {
  return (
    <p className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-[13px] text-foreground/80">
      <span className="num mr-1.5 font-semibold text-muted-foreground">#{q.no}</span>
      {q.text}
    </p>
  );
}

function EditDialog({ q, onClose }: { q: QuestionView; onClose: () => void }) {
  const { pending, run } = useAction();
  const [text, setText] = useState(q.text);
  const [category, setCategory] = useState<QuestionCategory>(q.category);
  const internal = q.audience === "internal";
  return (
    <Shell
      title={`Edit ${internal ? "internal note" : "item"} #${q.no}`}
      description={
        internal
          ? "Internal CPA notes stay inside the app."
          : q.timesSent > 0
            ? "This item was already sent. The client has the earlier wording until the next workbook goes out."
            : "This wording goes into the client workbook as written."
      }
      onClose={onClose}
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button
            disabled={pending || text.trim() === ""}
            onClick={() => run(() => updateQuestionAction({ questionId: q.id, text, category }), { onDone: onClose })}
          >
            Save changes
          </Button>
        </>
      }
    >
      <div className="grid gap-3">
        <div className="grid gap-1.5">
          <Label htmlFor={`edit-text-${q.id}`}>Question</Label>
          <Textarea id={`edit-text-${q.id}`} value={text} onChange={(e) => setText(e.target.value)} className="min-h-28" />
        </div>
        <div className="grid gap-1.5">
          <Label>Category</Label>
          <Select value={category} onValueChange={(v) => setCategory(v as QuestionCategory)}>
            <SelectTrigger className="w-full sm:w-64">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {CATEGORY_ORDER.map((c) => (
                <SelectItem key={c} value={c}>
                  {CATEGORY_LABEL[c]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
    </Shell>
  );
}

function AnswerDialog({ q, onClose }: { q: QuestionView; onClose: () => void }) {
  const { pending, run } = useAction();
  const [answer, setAnswer] = useState(q.answer ?? "");
  const waiting = q.holds.filter((h) => h.status === "client_question").length;
  return (
    <Shell
      title={q.answer ? `Edit the answer to item #${q.no}` : `Mark item #${q.no} as answered`}
      description="Record what the client told you, in their words where you can."
      onClose={onClose}
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button
            disabled={pending || answer.trim() === ""}
            onClick={() => run(() => answerQuestionAction({ questionId: q.id, answer }), { onDone: onClose })}
          >
            {q.answer ? "Save answer" : "Mark answered"}
          </Button>
        </>
      }
    >
      <div className="grid gap-3">
        <QuestionQuote q={q} />
        <div className="grid gap-1.5">
          <Label htmlFor={`answer-${q.id}`}>Client answer</Label>
          <Textarea id={`answer-${q.id}`} value={answer} onChange={(e) => setAnswer(e.target.value)} className="min-h-24" autoFocus />
        </div>
        {waiting > 0 ? (
          <p className="text-xs text-muted-foreground">
            {plural(waiting, "held line")} {waiting === 1 ? "goes" : "go"} back to the Hold Queue with this answer as support. Nothing is
            approved here: you still classify and approve each line there.
          </p>
        ) : null}
      </div>
    </Shell>
  );
}

function SupersedeDialog({ q, onClose }: { q: QuestionView; onClose: () => void }) {
  const { pending, run } = useAction();
  const [text, setText] = useState(q.text);
  return (
    <Shell
      title={`Supersede item #${q.no}`}
      description="The new wording becomes a new item with its own number. This one is kept as superseded, so the history shows what was asked before."
      onClose={onClose}
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button
            disabled={pending || text.trim() === "" || text.trim() === q.text.trim()}
            onClick={() => run(() => supersedeQuestionAction({ questionId: q.id, text }), { onDone: onClose })}
          >
            Create replacement
          </Button>
        </>
      }
    >
      <div className="grid gap-3">
        <QuestionQuote q={q} />
        <div className="grid gap-1.5">
          <Label htmlFor={`supersede-${q.id}`}>New question</Label>
          <Textarea id={`supersede-${q.id}`} value={text} onChange={(e) => setText(e.target.value)} className="min-h-28" autoFocus />
        </div>
        <p className="text-xs text-muted-foreground">
          The replacement starts as a draft and keeps the same held lines, amount and month. It goes out with the next workbook.
        </p>
      </div>
    </Shell>
  );
}

function CloseDialog({ q, onClose }: { q: QuestionView; onClose: () => void }) {
  const { pending, run } = useAction();
  const [note, setNote] = useState("");
  const internal = q.audience === "internal";
  const waiting = q.holds.filter((h) => h.status === (internal ? "internal_question" : "client_question")).length;
  return (
    <Shell
      title={internal ? `Resolve internal note #${q.no}` : `Close item #${q.no}`}
      description={
        internal
          ? "Write down the judgment call so the reasoning is on file. The note stays internal."
          : "Close an item that no longer needs the client. It is kept in the history and never asked again."
      }
      onClose={onClose}
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button
            disabled={pending || (internal && note.trim() === "")}
            onClick={() => run(() => closeQuestionAction({ questionId: q.id, note }), { onDone: onClose })}
          >
            {internal ? "Resolve note" : "Close item"}
          </Button>
        </>
      }
    >
      <div className="grid gap-3">
        <QuestionQuote q={q} />
        <div className="grid gap-1.5">
          <Label htmlFor={`close-${q.id}`}>{internal ? "Resolution note" : "Reason (optional, CPA only)"}</Label>
          <Textarea id={`close-${q.id}`} value={note} onChange={(e) => setNote(e.target.value)} className="min-h-20" autoFocus />
        </div>
        {waiting > 0 ? (
          <p className="text-xs text-muted-foreground">
            {plural(waiting, "held line")} {waiting === 1 ? "goes" : "go"} back to the Hold Queue as open, still to be classified and approved by
            you.
          </p>
        ) : null}
      </div>
    </Shell>
  );
}
