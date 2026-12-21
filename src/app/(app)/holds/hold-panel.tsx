"use client";

import { Ban, MessageCircleQuestion, MessageSquareLock, Plus, ShieldAlert, Undo2, X } from "lucide-react";
import { useImperativeHandle, useMemo, useState } from "react";

import { Mask, Money } from "@/components/app/money";
import { Callout, Pill } from "@/components/app/pill";
import { ConfidenceBadge } from "@/components/app/status-pill";
import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ID } from "@/lib/db/types";
import { normalizePayee, UNCLASSIFIED } from "@/lib/engine/rules";
import { formatDate, formatMoney, formatTimestamp, formatUsd, maskAccount, titleCase, toCents } from "@/lib/format";
import { cn } from "@/lib/utils";

import { CheckRow, Field, NativeSelect } from "../rules/form-bits";
import { BacktestPanel, RuleMatchFields, useBacktest, useRuleHistory } from "../rules/rule-fields";
import {
  BLANK_RULE_FORM,
  DETAIL_TOKENS_HINT,
  draftRule,
  isPlaceholderCategory,
  ruleBlockers,
  ruleInputFrom,
  ruleMatchesLine,
  suggestPattern,
  type RuleField,
  type RuleFormState,
} from "../rules/rule-logic";
import { approveHoldAction, reopenHoldAction } from "./actions";
import { CategorySelect, ClassificationFields, type ClassificationErrors } from "./classification-fields";
import { sourceLine, STATUS_TONE } from "./hold-card";
import {
  approvalBlockers,
  BASIS_KINDS,
  BASIS_LABEL,
  basisCitation,
  cleanClassification,
  FLAG_INFO,
  HOLD_STATUS_LABEL,
  initialClassification,
  memoFor,
  needsBasis,
  parseBasisCitation,
  SPLIT_CATEGORY,
  splitDifferenceLabel,
  splitStatus,
  type AccountView,
  type ApprovalBlocker,
  type ApprovalForm,
  type BasisInput,
  type BasisKind,
  type ClassificationInput,
  type EntityView,
  type HoldView,
  type SplitRowInput,
} from "./hold-logic";

/** What the queue's keyboard shortcuts can ask the open panel to do. */
export interface HoldPanelHandle {
  /** A: approve with the current form values, or focus the first thing that is missing. */
  approve: () => void;
  /** R: turn "Save as Standing Rule" on or off. */
  toggleRule: () => void;
}

interface SplitRowText {
  key: number;
  category: string;
  /** Dollars as typed, in the direction of the line. */
  amount: string;
  memo: string;
}

function fieldIdFor(b: ApprovalBlocker): string {
  switch (b.field) {
    case "category":
      return "hp-category";
    case "bucket":
      return "hp-bucket";
    case "payee":
      return "hp-payee";
    case "detail":
      return "hp-detail";
    case "basis":
      return "hp-basis";
    case "basis_note":
      return "hp-basis-note";
    case "flags":
      return "hp-flags";
    case "split":
      if (/at least two/.test(b.message)) return "hp-split-add";
      return `hp-split-${b.row ?? 0}-${/enter an amount|add up/.test(b.message) ? "amount" : "category"}`;
  }
}

function focusField(id: string) {
  const el = document.getElementById(id);
  if (!el) return;
  el.scrollIntoView({ block: "center", behavior: "smooth" });
  el.focus({ preventScroll: true });
}

const RULE_FIELD_ID: Record<RuleField, string> = {
  name: "hp-rule-name",
  pattern: "hp-rule-pattern",
  amount: "hp-rule-amount-min",
  account: "hp-rule-account",
  target_category: "hp-category",
  bucket: "hp-bucket",
  payee_label: "hp-payee",
  detail_template: "hp-detail",
};

// ---------------------------------------------------------------- header

function LineHeader({ hold, entity, account }: { hold: HoldView; entity: EntityView; account: AccountView | undefined }) {
  return (
    <header className="border-b border-border px-4 py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 text-xs text-muted-foreground">
          <span className="num font-medium text-foreground">{formatDate(hold.txn_date, { year: true })}</span>
          <span className="mx-1.5">in</span>
          <span className="font-medium text-foreground">{entity.short_name}</span> {account?.name ?? "Unknown account"} <Mask last4={account?.mask} />
        </div>
        <Money cents={hold.amount_cents} symbol className="shrink-0 text-base font-semibold" />
      </div>
      <div className="mt-1 text-sm font-semibold break-words">{hold.bank_description}</div>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <Pill tone={STATUS_TONE[hold.status]}>{HOLD_STATUS_LABEL[hold.status]}</Pill>
        <ConfidenceBadge confidence={hold.confidence} evidence={hold.evidence_type} />
        {hold.guardrail_flags.map((f) => (
          <Pill key={f} tone={FLAG_INFO[f].tone}>
            {FLAG_INFO[f].label}
          </Pill>
        ))}
      </div>
      <p className="mt-2 text-xs leading-snug text-muted-foreground">
        {sourceLine(hold)}
        {hold.qbo_memo ? <span> QBO memo: {hold.qbo_memo}</span> : null}
      </p>
    </header>
  );
}

// ---------------------------------------------------------------- decided or dismissed

function DecidedView({ hold, entity, account }: { hold: HoldView; entity: EntityView; account: AccountView | undefined }) {
  const { pending, run } = useAction();
  const canReopen = hold.status === "approved" || hold.status === "dismissed";
  return (
    <>
      <LineHeader hold={hold} entity={entity} account={account} />
      <div className="space-y-4 px-4 py-4 text-sm">
        {hold.status === "dismissed" ? (
          <Callout tone="idle" title="Dismissed: no entry needed">
            {hold.citation ?? "No reason was recorded."}
            <div className="mt-1 text-xs text-muted-foreground">
              {hold.decided_by ? `By ${hold.decided_by}` : null}
              {hold.decided_at ? `, ${formatTimestamp(hold.decided_at)}` : null}
            </div>
          </Callout>
        ) : (
          <dl className="space-y-3">
            <div>
              <dt className="text-xs font-medium text-muted-foreground">Approved category</dt>
              <dd className="mt-0.5 font-semibold">
                {hold.decided_category === SPLIT_CATEGORY ? `Split across ${hold.decided_splits?.length ?? 0} categories` : hold.decided_category}
              </dd>
            </div>
            {hold.decided_splits && hold.decided_splits.length > 0 ? (
              <div>
                <dt className="text-xs font-medium text-muted-foreground">Split rows</dt>
                <dd className="mt-1 overflow-hidden rounded-md border border-border">
                  <ul className="divide-y divide-border">
                    {hold.decided_splits.map((s, i) => (
                      <li key={i} className="px-2.5 py-1.5">
                        <div className="flex items-baseline justify-between gap-3">
                          <span className="font-medium">{s.category}</span>
                          <Money cents={s.amount_cents} />
                        </div>
                        <div className="font-mono text-[11px] break-words text-muted-foreground">{s.memo}</div>
                      </li>
                    ))}
                  </ul>
                </dd>
              </div>
            ) : null}
            <div>
              <dt className="text-xs font-medium text-muted-foreground">Memo</dt>
              <dd className="mt-0.5 rounded-md border border-border bg-muted/50 px-2.5 py-1.5 font-mono text-xs break-words">
                {hold.decided_memo}
              </dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-muted-foreground">Decision</dt>
              <dd className="mt-0.5 text-xs">
                Approved by {hold.decided_by ?? "the CPA"}
                {hold.decided_at ? `, ${formatTimestamp(hold.decided_at)}` : ""}.{hold.citation ? ` Basis: ${hold.citation}.` : ""}
              </dd>
            </div>
          </dl>
        )}

        {hold.status === "posted" ? (
          <Callout tone="ok" title="Posted in QBO">
            This line was posted by a verified Claude for Chrome batch{hold.batch ? ` (batch ${hold.batch.batch_no})` : ""}. To change it,
            propose an adjustment.
          </Callout>
        ) : hold.status === "batched" ? (
          <Callout tone="ai" title={`In Claude for Chrome batch${hold.batch ? ` ${hold.batch.batch_no}` : ""}`}>
            {hold.batch?.status === "draft"
              ? "The batch is still a draft. Discard the draft in the Batch Runner to change this line."
              : "The batch is approved, so this line can no longer be reopened here."}
          </Callout>
        ) : hold.status === "approved" ? (
          <Callout tone="idle" title="Queued, not posted">
            Nothing has been posted to QBO. The line waits for a Claude for Chrome batch, which you approve separately.
            {hold.batch ? ` It currently sits in draft batch ${hold.batch.batch_no}.` : ""}
          </Callout>
        ) : null}

        {canReopen ? (
          <div className="flex flex-wrap items-center gap-3 border-t border-border pt-3">
            <Button variant="outline" disabled={pending} onClick={() => run(() => reopenHoldAction(hold.id))} data-testid="reopen-hold">
              <Undo2 />
              Reopen
            </Button>
            <p className="min-w-0 flex-1 text-xs text-muted-foreground">
              Sends the line back to open and clears the decision. The audit log keeps what was decided.
              {hold.batch?.status === "draft" ? ` It is taken out of draft batch ${hold.batch.batch_no}.` : ""}
            </p>
          </div>
        ) : null}
      </div>
    </>
  );
}

// ---------------------------------------------------------------- classify and approve

function PendingForm({
  ref,
  hold,
  entity,
  account,
  onRoute,
  onDismiss,
}: {
  ref: React.Ref<HoldPanelHandle>;
  hold: HoldView;
  entity: EntityView;
  account: AccountView | undefined;
  onRoute: (audience: "client" | "internal") => void;
  onDismiss: () => void;
}) {
  const coaNames = useMemo(() => entity.coa.map((a) => a.name), [entity.coa]);
  const [c, setC] = useState<ClassificationInput>(() => initialClassification(hold, coaNames));
  const [splitOn, setSplitOn] = useState(false);
  const [rows, setRows] = useState<SplitRowText[]>([]);
  const [basis, setBasis] = useState<BasisInput>(() => (needsBasis(hold.evidence_type) ? parseBasisCitation(hold.citation) : { kind: "", note: "" }));
  const [flagsConfirmed, setFlagsConfirmed] = useState(false);
  const [ruleOn, setRuleOn] = useState(false);
  const [rule, setRule] = useState<RuleFormState>(() => ({
    ...BLANK_RULE_FORM,
    ...suggestPattern([hold.bank_description]),
    name: "",
    direction: hold.amount_cents < 0 ? "outflow" : "inflow",
    detail_template: "",
  }));
  const [ruleConfirmed, setRuleConfirmed] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const { pending, run } = useAction();

  // ---- the approval gate, exactly as the server runs it
  const splits: SplitRowInput[] | null = splitOn
    ? rows.map((r) => ({ category: r.category, amount_cents: r.amount.trim() ? toCents(r.amount) : null, memo: r.memo }))
    : null;
  const form: ApprovalForm = { classification: c, splits, basis, flagsConfirmed };
  const blockers = approvalBlockers(hold, form, { coaNames, structuredMemo: entity.structured_memo });
  const errors: ClassificationErrors & Partial<Record<"basis" | "basis_note" | "flags", string>> = {};
  if (attempted) {
    for (const b of blockers) if (b.field !== "split") errors[b.field] ??= b.message;
  }
  const splitErrors = attempted ? blockers.filter((b) => b.field === "split") : [];
  const split = splitOn ? splitStatus(hold.amount_cents, splits ?? []) : null;

  // ---- save as standing rule
  const clean = cleanClassification(c);
  const defaultRuleName = clean.payee || titleCase(normalizePayee(hold.bank_description).toLowerCase()) || "New rule";
  const ruleInput = useMemo(
    () =>
      ruleInputFrom({
        ...rule,
        name: rule.name.trim() || defaultRuleName,
        match_field: "description",
        target_category: clean.category,
        event: clean.event,
        bucket: clean.bucket,
        payee_label: clean.payee,
        detail_template: rule.detail_template.trim() || clean.detail,
      }),
    [rule, defaultRuleName, clean.category, clean.event, clean.bucket, clean.payee, clean.detail],
  );
  const history = useRuleHistory(entity.id, ruleOn);
  const backtest = useBacktest(entity.id, ruleInput, ruleOn ? history.lines : null);
  const ruleErrors: Partial<Record<RuleField, string>> = {};
  let ruleProblem: { id: string; message: string } | null = null;
  if (ruleOn) {
    if (splitOn) {
      ruleProblem = { id: "hp-split-toggle", message: "A standing rule assigns one category. Turn off the split to save a rule." };
    } else {
      const own = ruleBlockers(ruleInput, { coaNames, accountIds: [hold.account_id] });
      for (const b of own) ruleErrors[b.field] ??= b.message;
      if (own.length === 0) {
        const matches = ruleMatchesLine(draftRule(entity.id, ruleInput), {
          description: hold.bank_description,
          memo: hold.qbo_memo,
          amount_cents: hold.amount_cents,
          account_id: hold.account_id,
        });
        if (!matches) ruleErrors.pattern = "This rule would not match the line you are approving. Adjust the pattern, direction or amount range.";
      }
      const firstField = (Object.keys(ruleErrors) as RuleField[])[0];
      if (firstField) ruleProblem = { id: RULE_FIELD_ID[firstField], message: ruleErrors[firstField]! };
      else if (backtest && backtest.conflict_count > 0 && !ruleConfirmed) {
        ruleProblem = { id: "hp-rule-confirm", message: "Confirm the backtest conflicts to save the standing rule." };
      }
    }
  }
  const shownRuleErrors = attempted ? ruleErrors : ruleErrors.pattern && rule.pattern.trim() ? { pattern: ruleErrors.pattern } : {};

  function approve() {
    if (pending) return;
    setAttempted(true);
    if (blockers.length > 0) {
      focusField(fieldIdFor(blockers[0]));
      return;
    }
    if (ruleProblem) {
      focusField(ruleProblem.id);
      return;
    }
    run(() =>
      approveHoldAction({
        hold_id: hold.id,
        classification: c,
        splits,
        basis,
        flags_confirmed: flagsConfirmed,
        rule: ruleOn
          ? {
              name: ruleInput.name,
              pattern: ruleInput.pattern,
              match_type: ruleInput.match_type,
              direction: ruleInput.direction,
              amount_min_cents: ruleInput.amount_min_cents,
              amount_max_cents: ruleInput.amount_max_cents,
              this_account_only: ruleInput.account_id !== null,
              pre_approved: ruleInput.pre_approved,
              detail_template: rule.detail_template,
              confirm_conflicts: ruleConfirmed,
            }
          : null,
      }),
    );
  }

  function toggleRule() {
    const next = !ruleOn;
    setRuleOn(next);
    if (next) requestAnimationFrame(() => document.getElementById("hp-rule")?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
  }

  useImperativeHandle(ref, () => ({ approve, toggleRule }));

  function toggleSplit(on: boolean) {
    setSplitOn(on);
    if (on && rows.length === 0) {
      const usable = c.category !== UNCLASSIFIED && !isPlaceholderCategory(c.category) ? c.category : "";
      setRows([
        { key: 1, category: usable, amount: "", memo: "" },
        { key: 2, category: "", amount: "", memo: "" },
      ]);
    }
  }
  const patchRow = (key: number, p: Partial<SplitRowText>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...p } : r)));
  const blankRows = rows.filter((r) => !r.amount.trim());

  const flagTone = hold.guardrail_flags.length > 0;
  const allBlockers = attempted ? [...blockers.map((b) => b.message), ...(blockers.length === 0 && ruleProblem ? [ruleProblem.message] : [])] : [];

  return (
    <>
      <LineHeader hold={hold} entity={entity} account={account} />
      <div
        className="space-y-5 px-4 py-4"
        onKeyDown={(e) => {
          // Esc leaves the field, so J, K, A, R and Q work again.
          if (e.key === "Escape" && e.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) {
            e.target.blur();
          }
        }}
      >
        {hold.hold_reason ? (
          <p className="text-xs leading-snug text-muted-foreground">
            <span className="font-medium text-foreground">Why it is held: </span>
            {hold.hold_reason}
          </p>
        ) : null}

        {hold.questions.length > 0 ? (
          <Callout
            tone={hold.status === "open" ? "idle" : "warn"}
            title={
              hold.status === "internal_question"
                ? "Waiting on an internal CPA question"
                : hold.status === "client_question"
                  ? "Waiting on a client question"
                  : hold.questions.length === 1
                    ? "A question was asked about this line"
                    : "Questions were asked about this line"
            }
          >
            <ul className="mt-1 space-y-1.5">
              {hold.questions.map((q) => (
                <li key={q.id} className="text-xs">
                  <span className="num font-semibold">#{q.question_no}</span> ({q.audience === "client" ? "client" : "internal"}, {q.status}
                  {q.line_count > 1 ? `, covers ${q.line_count} lines` : ""}): {q.question_text}
                  {q.client_answer ? <div className="mt-0.5 font-medium text-foreground">Answer: {q.client_answer}</div> : null}
                </li>
              ))}
            </ul>
            {hold.status === "open" ? null : (
              <div className="mt-1.5 text-xs">You can still classify and approve the line here once you have the answer.</div>
            )}
          </Callout>
        ) : null}

        {flagTone ? (
          <Callout tone="bad" icon={<ShieldAlert />} title={hold.guardrail_flags.length === 1 ? "Guardrail flag on this line" : "Guardrail flags on this line"}>
            <ul className="mt-1 space-y-1.5">
              {hold.guardrail_flags.map((f) => (
                <li key={f} className="text-xs leading-snug">
                  <span className="font-semibold text-foreground">{FLAG_INFO[f].label}. </span>
                  {FLAG_INFO[f].explain({ entityName: entity.short_name, stopThresholdCents: entity.stop_threshold_cents })}
                </li>
              ))}
            </ul>
            <CheckRow id="hp-flags" checked={flagsConfirmed} onChange={setFlagsConfirmed} invalid={Boolean(errors.flags)} className="mt-2.5 text-xs font-medium text-foreground">
              I reviewed {hold.guardrail_flags.length === 1 ? "this flag" : "these flags"} and the classification below is correct.
            </CheckRow>
          </Callout>
        ) : null}

        <section aria-labelledby="hp-classify" className="space-y-3">
          <h3 id="hp-classify" className="text-sm font-semibold">
            Classify and Approve
          </h3>
          <ClassificationFields idPrefix="hp" value={c} onChange={(p) => setC((v) => ({ ...v, ...p }))} entity={entity} errors={errors} splitOn={splitOn} />
          <div>
            <div className="mb-1 text-xs font-medium text-muted-foreground">Memo preview</div>
            <div data-testid="memo-preview" className="rounded-md border border-border bg-muted/50 px-2.5 py-1.5 font-mono text-xs break-words">
              {memoFor(hold, c)}
            </div>
            <div className="mt-1 text-[11px] text-muted-foreground">EVENT | BUCKET | PAYEE | DETAIL || bank text</div>
          </div>
        </section>

        <section className="space-y-3">
          <CheckRow id="hp-split-toggle" checked={splitOn} onChange={toggleSplit}>
            <span className="font-medium">Split across categories</span>
            <span className="block text-xs text-muted-foreground">
              The rows must add up to {formatUsd(Math.abs(hold.amount_cents))} to the cent.
            </span>
          </CheckRow>
          {splitOn ? (
            <div data-testid="split-rows" className="space-y-2 rounded-lg border border-border p-2.5">
              {rows.map((r, i) => (
                <div key={r.key} className="grid grid-cols-[minmax(0,1fr)_6.5rem_1.75rem] items-start gap-1.5">
                  <CategorySelect
                    id={`hp-split-${i}-category`}
                    aria-label={`Split row ${i + 1} category`}
                    value={r.category}
                    onChange={(v) => patchRow(r.key, { category: v === UNCLASSIFIED ? "" : v })}
                    coa={entity.coa}
                    placeholder="Choose a category"
                  />
                  <Input
                    id={`hp-split-${i}-amount`}
                    aria-label={`Split row ${i + 1} amount`}
                    value={r.amount}
                    onChange={(e) => patchRow(r.key, { amount: e.target.value })}
                    inputMode="decimal"
                    placeholder="0.00"
                    className="num text-right"
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Remove split row ${i + 1}`}
                    onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))}
                  >
                    <X />
                  </Button>
                  <Input
                    aria-label={`Split row ${i + 1} detail`}
                    value={r.memo}
                    onChange={(e) => patchRow(r.key, { memo: e.target.value })}
                    placeholder="Detail for this row (blank uses the detail above)"
                    className="col-span-3 h-7 text-xs md:text-xs"
                  />
                </div>
              ))}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="flex gap-1.5">
                  <Button
                    id="hp-split-add"
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => setRows((rs) => [...rs, { key: Math.max(0, ...rs.map((x) => x.key)) + 1, category: "", amount: "", memo: "" }])}
                  >
                    <Plus />
                    Add row
                  </Button>
                  {split && split.difference_cents !== 0 && blankRows.length === 1 ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => patchRow(blankRows[0].key, { amount: formatMoney(split.difference_cents, { symbol: false }) })}
                    >
                      Fill the remainder
                    </Button>
                  ) : null}
                </div>
                {split ? (
                  <div data-testid="split-status" className={cn("text-xs font-medium", split.difference_cents === 0 && split.complete ? "text-ok" : "text-bad")}>
                    <span className="num">{formatUsd(split.total_cents)}</span> of <span className="num">{formatUsd(split.target_cents)}</span>:{" "}
                    {splitDifferenceLabel(split)}
                  </div>
                ) : null}
              </div>
              <p className="text-[11px] text-muted-foreground">
                Amounts follow the direction of the line. Enter a negative amount for a part that offsets the rest. Each row carries the
                memo above with its own detail.
              </p>
              {splitErrors.length > 0 ? (
                <ul role="alert" className="space-y-0.5 text-xs text-bad">
                  {splitErrors.map((b, i) => (
                    <li key={i}>{b.message}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </section>

        {needsBasis(hold.evidence_type) ? (
          <section className="space-y-3 rounded-lg border border-warn-line bg-warn-soft p-3">
            <div>
              <h3 className="text-sm font-semibold">No guessing: state the basis</h3>
              <p className="mt-0.5 text-xs text-foreground/75">
                {hold.evidence_type === "none"
                  ? "Nothing supports a category for this line yet."
                  : "The suggestion rests on the payee name alone, which is not support."}{" "}
                To approve it, say what the category is based on. Your answer becomes the citation on this line and is kept in the audit
                log.
              </p>
            </div>
            <div className="grid gap-3 sm:grid-cols-[11rem_minmax(0,1fr)]">
              <Field label="Basis" htmlFor="hp-basis" error={errors.basis ? "Choose the basis." : null}>
                <NativeSelect
                  id="hp-basis"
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
              <Field label="Short note" htmlFor="hp-basis-note" error={errors.basis_note ? "Add a short note." : null}>
                <Input
                  id="hp-basis-note"
                  value={basis.note}
                  onChange={(e) => setBasis((b) => ({ ...b, note: e.target.value }))}
                  aria-invalid={Boolean(errors.basis_note) || undefined}
                  placeholder="Recurring software subscription, confirmed on prior statements"
                  autoComplete="off"
                  maxLength={300}
                  className="bg-card"
                />
              </Field>
            </div>
            {basis.kind && basis.note.trim().length >= 3 ? (
              <p className="text-xs text-foreground/75">
                Citation: <span className="font-medium text-foreground">{basisCitation({ kind: basis.kind, note: basis.note })}</span>
              </p>
            ) : null}
          </section>
        ) : null}

        <section id="hp-rule" className="scroll-mt-24 space-y-3">
          <CheckRow id="hp-rule-toggle" checked={ruleOn} onChange={setRuleOn}>
            <span className="font-medium">
              Save as Standing Rule <span className="kbd ml-1">R</span>
            </span>
            <span className="block text-xs text-muted-foreground">
              Future lines of {entity.short_name} that match get this category and memo as a suggestion. The rule never applies to
              another entity.
            </span>
          </CheckRow>
          {ruleOn ? (
            <div className="space-y-3 rounded-lg border border-ai-line bg-ai-soft/50 p-3">
              <Field label="Rule name" htmlFor="hp-rule-name" hint="Blank uses the payee.">
                <Input
                  id="hp-rule-name"
                  value={rule.name}
                  onChange={(e) => setRule((r) => ({ ...r, name: e.target.value }))}
                  placeholder={defaultRuleName}
                  autoComplete="off"
                  className="bg-card"
                />
              </Field>
              <RuleMatchFields
                idPrefix="hp-rule"
                value={rule}
                onChange={(p) => {
                  setRule((r) => ({ ...r, ...p }));
                  setRuleConfirmed(false);
                }}
                accounts={account ? [{ id: account.id, label: `${account.name} ${maskAccount(account.mask)}` }] : []}
                entityName={entity.short_name}
                laneLimitCents={entity.auto_lane_under_cents}
                errors={shownRuleErrors}
              />
              <Field label="Detail on future lines" htmlFor="hp-rule-detail" optional hint={`Blank uses the detail above. ${DETAIL_TOKENS_HINT}`}>
                <Input
                  id="hp-rule-detail"
                  value={rule.detail_template}
                  onChange={(e) => setRule((r) => ({ ...r, detail_template: e.target.value }))}
                  placeholder={clean.detail || "{month}"}
                  autoComplete="off"
                  className="bg-card"
                />
              </Field>
              <p className="text-xs text-foreground/75">
                Assigns <span className="font-semibold text-foreground">{splitOn ? "a split, which a rule cannot do" : clean.category}</span> with
                the memo parts above.
              </p>
              <BacktestPanel
                backtest={backtest}
                loading={history.loading}
                error={history.error}
                entityName={entity.short_name}
                targetCategory={clean.category === UNCLASSIFIED ? "" : clean.category}
                accountLabels={account ? ({ [account.id]: `${account.name} ${maskAccount(account.mask)}` } as Record<ID, string>) : {}}
                confirmId="hp-rule-confirm"
                confirmed={ruleConfirmed}
                onConfirm={setRuleConfirmed}
                confirmInvalid={attempted && Boolean(backtest && backtest.conflict_count > 0) && !ruleConfirmed}
                className="bg-card"
              />
            </div>
          ) : null}
        </section>

        <section className="space-y-2 border-t border-border pt-4">
          {allBlockers.length > 0 ? (
            <div role="alert" data-testid="approve-blockers" className="rounded-lg border border-bad-line bg-bad-soft px-3 py-2 text-xs text-bad">
              <div className="font-semibold">This line cannot be approved yet</div>
              <ul className="mt-1 list-disc space-y-0.5 pl-4 text-foreground/80">
                {[...new Set(allBlockers)].map((m) => (
                  <li key={m}>{m}</li>
                ))}
              </ul>
            </div>
          ) : null}
          <Button onClick={approve} disabled={pending} className="h-9 w-full" data-testid="approve-hold">
            {pending ? "Approving..." : ruleOn ? "Approve, save rule and queue for Chrome batch" : "Approve and queue for Chrome batch"}
            <span className="kbd ml-1 border-primary-foreground/30 bg-primary-foreground/15 text-primary-foreground">A</span>
          </Button>
          <p className="text-xs text-muted-foreground">
            Nothing posts to QBO from here. The approved line joins a Claude for Chrome batch, which you review and approve separately.
          </p>
        </section>

        <section className="space-y-2 border-t border-border pt-4">
          <div className="text-xs font-medium text-muted-foreground">Or, without approving</div>
          {hold.status === "open" ? (
            <div className="grid gap-2">
              <Button variant="outline" onClick={() => onRoute("client")} disabled={pending} className="justify-start" data-testid="route-client">
                <MessageCircleQuestion />
                Route to Client Questions
                <span className="kbd ml-auto">Q</span>
              </Button>
              <Button variant="outline" onClick={() => onRoute("internal")} disabled={pending} className="justify-start" data-testid="route-internal">
                <MessageSquareLock />
                Route to Internal CPA Questions
                <span className="ml-auto text-[11px] font-normal text-muted-foreground">never sent to the client</span>
              </Button>
            </div>
          ) : null}
          <Button variant="ghost" size="sm" onClick={onDismiss} disabled={pending} className="text-muted-foreground" data-testid="dismiss-hold">
            <Ban />
            Dismiss: this line needs no entry
          </Button>
        </section>
      </div>
    </>
  );
}

/** The detail panel for the selected hold: classify and approve it, route it, dismiss it, or reopen a decision. */
export function HoldPanel({
  ref,
  hold,
  entity,
  account,
  onRoute,
  onDismiss,
  className,
}: {
  ref: React.Ref<HoldPanelHandle>;
  hold: HoldView;
  entity: EntityView;
  account: AccountView | undefined;
  onRoute: (audience: "client" | "internal") => void;
  onDismiss: () => void;
  className?: string;
}) {
  const pending = hold.status === "open" || hold.status === "client_question" || hold.status === "internal_question";
  return (
    <aside data-testid="hold-panel" aria-label="Selected held line" className={cn("card-surface overflow-hidden", className)}>
      {pending ? (
        <PendingForm
          // A new suggestion (a rule was saved, Claude reviewed the line) starts the form over.
          key={`${hold.id}:${hold.status}:${hold.suggested_category}:${hold.suggested_memo}:${hold.evidence_type}`}
          ref={ref}
          hold={hold}
          entity={entity}
          account={account}
          onRoute={onRoute}
          onDismiss={onDismiss}
        />
      ) : (
        <DecidedView key={hold.id} hold={hold} entity={entity} account={account} />
      )}
    </aside>
  );
}
