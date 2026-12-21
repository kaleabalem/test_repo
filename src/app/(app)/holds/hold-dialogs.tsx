"use client";

import { Lock } from "lucide-react";
import { useState } from "react";

import { Money } from "@/components/app/money";
import { Callout } from "@/components/app/pill";
import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type { QuestionCategory } from "@/lib/db/types";
import { QUESTION_CATEGORIES } from "@/lib/db/types";
import { formatDate, formatUsd, plural } from "@/lib/format";
import { cn } from "@/lib/utils";

import { CheckRow, Field, NativeSelect } from "../rules/form-bits";
import { approveGroupAction, dismissHoldAction, routeHoldsAction } from "./actions";
import { ClassificationFields, type ClassificationErrors } from "./classification-fields";
import {
  approvalBlockers,
  BASIS_KINDS,
  BASIS_LABEL,
  defaultQuestionCategory,
  draftQuestionFor,
  FLAG_INFO,
  initialClassification,
  memoFor,
  needsBasis,
  QUESTION_CATEGORY_LABEL,
  suggestsInternal,
  type ApprovalForm,
  type BasisInput,
  type BasisKind,
  type ClassificationInput,
  type EntityView,
  type HoldView,
} from "./hold-logic";

function LineList({ holds, memo }: { holds: HoldView[]; memo?: (h: HoldView) => string }) {
  return (
    <ul className="scroll-thin max-h-48 divide-y divide-border overflow-y-auto rounded-md border border-border">
      {holds.map((h) => (
        <li key={h.id} className="px-2.5 py-1.5">
          <div className="flex items-baseline gap-3">
            <span className="num w-12 shrink-0 text-xs text-muted-foreground">{formatDate(h.txn_date)}</span>
            <span className="min-w-0 flex-1 truncate text-xs font-medium" title={h.bank_description}>
              {h.bank_description}
            </span>
            <Money cents={h.amount_cents} className="shrink-0 text-xs" />
          </div>
          {memo ? <div className="mt-0.5 font-mono text-[11px] break-words text-muted-foreground">{memo(h)}</div> : null}
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------- route to questions

function RouteForm({
  holds,
  entity,
  initialAudience,
  onClose,
}: {
  holds: HoldView[];
  entity: EntityView;
  initialAudience: "client" | "internal";
  onClose: () => void;
}) {
  const [audience, setAudience] = useState(initialAudience);
  const [text, setText] = useState(() => draftQuestionFor(holds));
  const [category, setCategory] = useState<QuestionCategory>(() => defaultQuestionCategory(holds));
  const [context, setContext] = useState("");
  const [attempted, setAttempted] = useState(false);
  const { pending, run } = useAction();
  const total = holds.reduce((s, h) => s + h.amount_cents, 0);
  const missing = text.trim().length < 5;

  function submit() {
    setAttempted(true);
    if (missing) {
      document.getElementById("route-text")?.focus();
      return;
    }
    run(
      () =>
        routeHoldsAction({
          hold_ids: holds.map((h) => h.id),
          audience,
          question_text: text,
          category,
          internal_context: context.trim() || null,
        }),
      { onDone: onClose },
    );
  }

  return (
    <form
      className="contents"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <DialogHeader>
        <DialogTitle>{audience === "client" ? "Route to Client Questions" : "Route to Internal CPA Questions"}</DialogTitle>
        <DialogDescription>
          {holds.length === 1
            ? `One numbered question for this ${entity.short_name} line.`
            : `One numbered question that covers all ${holds.length} ${entity.short_name} charges, ${formatUsd(total)} in total.`}
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-4">
        <div role="radiogroup" aria-label="Who the question is for" className="grid grid-cols-2 gap-1 rounded-lg border border-border bg-muted/50 p-1">
          {(["client", "internal"] as const).map((a) => (
            <button
              key={a}
              type="button"
              role="radio"
              aria-checked={audience === a}
              onClick={() => setAudience(a)}
              className={cn(
                "h-7 rounded-md text-xs font-medium transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                audience === a ? "bg-card shadow-sm" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {a === "client" ? "Client question" : "Internal CPA question"}
            </button>
          ))}
        </div>

        {audience === "internal" ? (
          <Callout tone="idle" icon={<Lock />} title="Internal only">
            Internal questions are never exported or emailed to the client. They stay in the Internal CPA Questions list.
          </Callout>
        ) : suggestsInternal(holds) ? (
          <Callout tone="warn" title="Consider keeping this internal">
            {holds.length === 1 ? "This line carries" : "These lines carry"} a tax, related party, intercompany or label advance flag. Those are
            usually CPA calls, not client questions.
          </Callout>
        ) : (
          <p className="text-xs text-muted-foreground">
            Saved as a draft. The client sees it only in an Open Items export or email that you approve. Account numbers are masked
            automatically.
          </p>
        )}

        <LineList holds={holds} />

        <Field label="Question, one line" htmlFor="route-text" error={attempted && missing ? "Write the question first." : null}>
          <Textarea
            id="route-text"
            value={text}
            onChange={(e) => setText(e.target.value.replace(/\n+/g, " "))}
            rows={3}
            maxLength={1000}
            aria-invalid={(attempted && missing) || undefined}
          />
        </Field>
        <Field label="Group in Open Items" htmlFor="route-category">
          <NativeSelect id="route-category" value={category} onChange={(e) => setCategory(e.target.value as QuestionCategory)}>
            {QUESTION_CATEGORIES.map((k) => (
              <option key={k} value={k}>
                {QUESTION_CATEGORY_LABEL[k]}
              </option>
            ))}
          </NativeSelect>
        </Field>
        <Field label="CPA context" htmlFor="route-context" optional hint="For your own notes. Never exported or sent.">
          <Input id="route-context" value={context} onChange={(e) => setContext(e.target.value)} autoComplete="off" maxLength={1000} />
        </Field>
      </div>

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={pending}>
          Cancel
        </Button>
        <Button type="submit" disabled={pending} data-testid="route-submit">
          {pending ? "Saving..." : audience === "client" ? "Add to Client Questions" : "Add to Internal CPA Questions"}
        </Button>
      </DialogFooter>
    </form>
  );
}

export interface RouteRequest {
  holds: HoldView[];
  entity: EntityView;
  audience: "client" | "internal";
}

/** Route one line, or one group of repetitive charges, to the open-items queue as ONE numbered question. */
export function RouteDialog({ request, onClose }: { request: RouteRequest | null; onClose: () => void }) {
  return (
    <Dialog open={request !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        {request ? (
          <RouteForm
            key={request.holds.map((h) => h.id).join(",")}
            holds={request.holds}
            entity={request.entity}
            initialAudience={request.audience}
            onClose={onClose}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------- dismiss

function DismissForm({ hold, onClose }: { hold: HoldView; onClose: () => void }) {
  const [reason, setReason] = useState("");
  const [attempted, setAttempted] = useState(false);
  const { pending, run } = useAction();
  const missing = reason.trim().length < 3;
  return (
    <form
      className="contents"
      onSubmit={(e) => {
        e.preventDefault();
        setAttempted(true);
        if (missing) {
          document.getElementById("dismiss-reason")?.focus();
          return;
        }
        run(() => dismissHoldAction(hold.id, reason), { onDone: onClose });
      }}
    >
      <DialogHeader>
        <DialogTitle>Dismiss this line</DialogTitle>
        <DialogDescription>
          For a line that needs no entry in QBO. Nothing is deleted: the line stays on record as dismissed, with your reason, and can be
          reopened.
        </DialogDescription>
      </DialogHeader>
      <div className="space-y-4">
        <LineList holds={[hold]} />
        <Field label="Why it needs no entry" htmlFor="dismiss-reason" error={attempted && missing ? "A reason is required." : null}>
          <Textarea
            id="dismiss-reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            rows={2}
            maxLength={500}
            placeholder="Already recorded in QBO by the bank feed as TD-2041"
            aria-invalid={(attempted && missing) || undefined}
          />
        </Field>
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={pending}>
          Cancel
        </Button>
        <Button type="submit" disabled={pending} data-testid="dismiss-submit">
          {pending ? "Dismissing..." : "Dismiss line"}
        </Button>
      </DialogFooter>
    </form>
  );
}

export function DismissDialog({ hold, onClose }: { hold: HoldView | null; onClose: () => void }) {
  return (
    <Dialog open={hold !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">{hold ? <DismissForm key={hold.id} hold={hold} onClose={onClose} /> : null}</DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------- bulk approve a group

function BulkForm({ holds, entity, onClose }: { holds: HoldView[]; entity: EntityView; onClose: () => void }) {
  // A line at or above the stop threshold always stops for the CPA on its own.
  const included = holds.filter((h) => h.status === "open" && !h.guardrail_flags.includes("over_stop_threshold"));
  const left = holds.filter((h) => !included.includes(h));
  const coaNames = entity.coa.map((a) => a.name);
  const [c, setC] = useState<ClassificationInput>(() => initialClassification(included[0] ?? holds[0], coaNames));
  const [basis, setBasis] = useState<BasisInput>({ kind: "", note: "" });
  const [flagsConfirmed, setFlagsConfirmed] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const { pending, run } = useAction();

  const basisNeeded = included.some((h) => needsBasis(h.evidence_type));
  const flags = [...new Set(included.flatMap((h) => h.guardrail_flags))];
  const form: ApprovalForm = { classification: c, splits: null, basis, flagsConfirmed };
  const blockers = included.flatMap((h) => approvalBlockers(h, form, { coaNames, structuredMemo: entity.structured_memo }));
  const errors: ClassificationErrors & Partial<Record<"basis" | "basis_note" | "flags", string>> = {};
  if (attempted) for (const b of blockers) if (b.field !== "split") errors[b.field] ??= b.message;
  const total = included.reduce((s, h) => s + h.amount_cents, 0);

  function submit() {
    setAttempted(true);
    if (included.length === 0) return;
    if (blockers.length > 0) {
      const id = { category: "bulk-category", bucket: "bulk-bucket", payee: "bulk-payee", detail: "bulk-detail", basis: "bulk-basis", basis_note: "bulk-basis-note", flags: "bulk-flags", split: "bulk-category" }[blockers[0].field];
      document.getElementById(id)?.focus();
      return;
    }
    run(
      () => approveGroupAction({ hold_ids: included.map((h) => h.id), classification: c, basis, flags_confirmed: flagsConfirmed }),
      { onDone: onClose },
    );
  }

  return (
    <form
      className="contents"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <DialogHeader>
        <DialogTitle>Approve {plural(included.length, "charge")} with one classification</DialogTitle>
        <DialogDescription>
          {entity.short_name}, {formatUsd(total)} in total. Each line keeps its own memo with its own bank text. Nothing posts to QBO: the
          lines are queued for a Claude for Chrome batch.
        </DialogDescription>
      </DialogHeader>

      <div className="scroll-thin -mx-4 max-h-[60vh] space-y-4 overflow-y-auto px-4 py-1">
        {flags.length > 0 ? (
          <Callout tone="bad" title="Guardrail flags in this group">
            <ul className="mt-1 space-y-1">
              {flags.map((f) => (
                <li key={f} className="text-xs leading-snug">
                  <span className="font-semibold text-foreground">{FLAG_INFO[f].label}. </span>
                  {FLAG_INFO[f].explain({ entityName: entity.short_name, stopThresholdCents: entity.stop_threshold_cents })}
                </li>
              ))}
            </ul>
            <CheckRow id="bulk-flags" checked={flagsConfirmed} onChange={setFlagsConfirmed} invalid={Boolean(errors.flags)} className="mt-2 text-xs font-medium text-foreground">
              I reviewed these flags and the classification below is correct for every line.
            </CheckRow>
          </Callout>
        ) : null}

        <ClassificationFields idPrefix="bulk" value={c} onChange={(p) => setC((v) => ({ ...v, ...p }))} entity={entity} errors={errors} />

        {basisNeeded ? (
          <div className="space-y-3 rounded-lg border border-warn-line bg-warn-soft p-3">
            <p className="text-xs text-foreground/75">
              <span className="font-semibold text-foreground">No guessing: state the basis. </span>
              At least one of these lines has no support beyond the payee name. Your answer becomes the citation on those lines.
            </p>
            <div className="grid gap-3 sm:grid-cols-[11rem_minmax(0,1fr)]">
              <Field label="Basis" htmlFor="bulk-basis" error={errors.basis ? "Choose the basis." : null}>
                <NativeSelect
                  id="bulk-basis"
                  value={basis.kind}
                  onChange={(e) => setBasis((b) => ({ ...b, kind: e.target.value as BasisKind | "" }))}
                  aria-invalid={Boolean(errors.basis) || undefined}
                  className="bg-card"
                >
                  <option value="">Choose the basis</option>
                  {BASIS_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {BASIS_LABEL[k]}
                    </option>
                  ))}
                </NativeSelect>
              </Field>
              <Field label="Short note" htmlFor="bulk-basis-note" error={errors.basis_note ? "Add a short note." : null}>
                <Input
                  id="bulk-basis-note"
                  value={basis.note}
                  onChange={(e) => setBasis((b) => ({ ...b, note: e.target.value }))}
                  aria-invalid={Boolean(errors.basis_note) || undefined}
                  autoComplete="off"
                  maxLength={300}
                  className="bg-card"
                />
              </Field>
            </div>
          </div>
        ) : null}

        <div>
          <div className="mb-1 text-xs font-medium text-muted-foreground">Lines and the memo each will carry</div>
          <LineList holds={included} memo={(h) => memoFor(h, c)} />
        </div>

        {left.length > 0 ? (
          <Callout tone="warn" title={`${plural(left.length, "line")} left out`}>
            {left.map((h) => `${formatDate(h.txn_date)} ${formatUsd(h.amount_cents)}`).join(", ")}: at or above the{" "}
            {formatUsd(entity.stop_threshold_cents)} stop threshold, or no longer open. Approve {left.length === 1 ? "it" : "them"} one by
            one.
          </Callout>
        ) : null}

        {attempted && blockers.length > 0 ? (
          <div role="alert" className="rounded-lg border border-bad-line bg-bad-soft px-3 py-2 text-xs text-bad">
            <div className="font-semibold">These lines cannot be approved yet</div>
            <ul className="mt-1 list-disc space-y-0.5 pl-4 text-foreground/80">
              {[...new Set(blockers.map((b) => b.message))].map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={pending}>
          Cancel
        </Button>
        <Button type="submit" disabled={pending || included.length === 0} data-testid="bulk-submit">
          {pending ? "Approving..." : `Approve ${plural(included.length, "line")} and queue for Chrome batch`}
        </Button>
      </DialogFooter>
    </form>
  );
}

export interface BulkRequest {
  holds: HoldView[];
  entity: EntityView;
}

/** Approve a group of repetitive charges of one entity with one classification. */
export function BulkApproveDialog({ request, onClose }: { request: BulkRequest | null; onClose: () => void }) {
  return (
    <Dialog open={request !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-xl">
        {request ? (
          <BulkForm key={request.holds.map((h) => h.id).join(",")} holds={request.holds} entity={request.entity} onClose={onClose} />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
