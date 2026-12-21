"use client";

import { useEffect, useMemo, useState } from "react";

import { Money } from "@/components/app/money";
import { Input } from "@/components/ui/input";
import type { ID } from "@/lib/db/types";
import { formatDate, formatUsd, periodLabel, plural } from "@/lib/format";
import { cn } from "@/lib/utils";

import { CheckRow, Field, NativeSelect } from "./form-bits";
import {
  DIRECTION_LABEL,
  draftRule,
  historyRangeLabel,
  MATCH_FIELD_LABEL,
  MATCH_TYPE_LABEL,
  ruleBlockers,
  runBacktest,
  SPLIT_CATEGORY,
  type BacktestView,
  type HistoryLine,
  type RuleField,
  type RuleFormState,
  type RuleInput,
} from "./rule-logic";

// ---------------------------------------------------------------- history

interface HistoryState {
  entityId: ID;
  lines: HistoryLine[] | null;
  error: string | null;
}

/**
 * Past lines of one entity for the live backtest preview. Loaded when a rule
 * form opens, one entity at a time. The server runs the backtest again on save.
 */
export function useRuleHistory(entityId: ID | null, enabled: boolean) {
  const [state, setState] = useState<HistoryState | null>(null);

  useEffect(() => {
    if (!enabled || !entityId) return;
    const controller = new AbortController();
    fetch(`/rules/history?entity=${encodeURIComponent(entityId)}`, { signal: controller.signal, cache: "no-store" })
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as { lines?: HistoryLine[]; error?: string } | null;
        if (!res.ok || !body?.lines) throw new Error(body?.error ?? "The past lines could not be loaded.");
        setState({ entityId, lines: body.lines, error: null });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setState({ entityId, lines: null, error: err instanceof Error ? err.message : "The past lines could not be loaded." });
      });
    return () => controller.abort();
  }, [entityId, enabled]);

  const mine = state && state.entityId === entityId ? state : null;
  return {
    lines: mine?.lines ?? null,
    error: mine?.error ?? null,
    loading: enabled && Boolean(entityId) && !mine,
  };
}

/** The backtest of a draft rule, or null while the rule cannot be tested yet (no pattern, bad amounts). */
export function useBacktest(entityId: ID, input: RuleInput, history: HistoryLine[] | null): BacktestView | null {
  return useMemo(() => {
    if (!history) return null;
    const untestable = ruleBlockers(input, { coaNames: [], accountIds: input.account_id ? [input.account_id] : [] }).some(
      (b) => b.field === "pattern" || b.field === "amount",
    );
    if (untestable) return null;
    return runBacktest(draftRule(entityId, input), history);
  }, [entityId, input, history]);
}

// ---------------------------------------------------------------- backtest panel

function HistoryRow({ line, accountLabels, tone }: { line: HistoryLine; accountLabels: Record<ID, string>; tone?: "bad" }) {
  const source = [
    line.line_no !== null ? `Statement line ${line.line_no}` : "Hold",
    periodLabel(line.period),
    accountLabels[line.account_id] ?? null,
    line.source_ref,
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <li className="flex items-start gap-3 px-3 py-1.5">
      <span className="num w-12 shrink-0 pt-px text-xs text-muted-foreground">{formatDate(line.posted_date)}</span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-xs font-medium" title={line.description}>
          {line.description}
        </div>
        <div className="truncate text-[11px] text-muted-foreground" title={source}>
          {source}
        </div>
      </div>
      <div className="shrink-0 text-right">
        <Money cents={line.amount_cents} className="text-xs" />
        <div className={cn("max-w-40 truncate text-[11px]", tone === "bad" ? "font-medium text-bad" : "text-muted-foreground")}>
          {line.decided_category === null
            ? "Not categorized yet"
            : line.decided_category === SPLIT_CATEGORY
              ? "Split across categories"
              : line.decided_category}
        </div>
      </div>
    </li>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: "ok" | "bad" }) {
  return (
    <div className="rounded-md border border-border bg-card px-2.5 py-1.5">
      <div className={cn("num text-base font-semibold", tone === "bad" && value > 0 && "text-bad", tone === "ok" && value > 0 && "text-ok")}>
        {value.toLocaleString("en-US")}
      </div>
      <div className="text-[11px] leading-tight text-muted-foreground">{label}</div>
    </div>
  );
}

/**
 * What a rule would have done over the entity's past lines: how many it matched,
 * how many agree with what was already decided, and every line it would have
 * categorized differently. A rule with conflicts needs an explicit confirmation.
 */
export function BacktestPanel({
  backtest,
  loading,
  error,
  entityName,
  targetCategory,
  accountLabels,
  confirmId,
  confirmed,
  onConfirm,
  confirmInvalid = false,
  className,
}: {
  backtest: BacktestView | null;
  loading: boolean;
  error: string | null;
  entityName: string;
  targetCategory: string;
  accountLabels: Record<ID, string>;
  confirmId: string;
  confirmed: boolean;
  onConfirm: (checked: boolean) => void;
  confirmInvalid?: boolean;
  className?: string;
}) {
  return (
    <div data-testid="backtest" className={cn("rounded-lg border border-border bg-muted/40 p-3", className)}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <div className="text-xs font-semibold">Backtest</div>
        <div className="text-[11px] text-muted-foreground">
          {backtest ? `${entityName} only: ${historyRangeLabel(backtest.range)}` : `${entityName} only`}
        </div>
      </div>

      {error ? (
        <p className="mt-2 text-xs text-bad">{error} The rule is still tested on the server when you save.</p>
      ) : loading ? (
        <p className="mt-2 text-xs text-muted-foreground">Loading the past lines of {entityName}...</p>
      ) : !backtest ? (
        <p className="mt-2 text-xs text-muted-foreground">Enter a pattern to see which past lines the rule would have matched.</p>
      ) : (
        <>
          <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Stat label="past lines matched" value={backtest.matched} />
            <Stat label={targetCategory ? `already ${targetCategory}` : "same category"} value={backtest.agreeing} tone="ok" />
            <Stat label="not categorized yet" value={backtest.undecided} />
            <Stat label="categorized differently" value={backtest.conflict_count} tone="bad" />
          </div>

          {backtest.matched === 0 ? (
            <p className="mt-2 text-xs text-muted-foreground">
              No past line matches this rule. It would only apply to lines that arrive later.
            </p>
          ) : null}

          {backtest.conflict_count > 0 ? (
            <div className="mt-3 overflow-hidden rounded-md border border-bad-line bg-bad-soft">
              <div className="px-3 py-1.5 text-xs font-semibold text-bad">
                {plural(backtest.conflict_count, "matched line")} {backtest.conflict_count === 1 ? "was" : "were"} categorized
                differently{targetCategory ? ` from ${targetCategory}` : ""}
              </div>
              <ul className="divide-y divide-bad-line/60 bg-card">
                {backtest.conflicts.map((l) => (
                  <HistoryRow key={l.id} line={l} accountLabels={accountLabels} tone="bad" />
                ))}
              </ul>
              {backtest.conflict_count > backtest.conflicts.length ? (
                <div className="px-3 py-1.5 text-[11px] text-bad">
                  And {backtest.conflict_count - backtest.conflicts.length} more not shown.
                </div>
              ) : null}
              <div className="border-t border-bad-line px-3 py-2">
                <CheckRow id={confirmId} checked={confirmed} onChange={onConfirm} invalid={confirmInvalid} className="text-xs">
                  I reviewed {backtest.conflict_count === 1 ? "this conflict" : `these ${backtest.conflict_count} conflicts`}. Save the
                  rule anyway. Lines already decided are not changed.
                </CheckRow>
              </div>
            </div>
          ) : null}

          {backtest.sample.length > 0 ? (
            <details className="mt-3 rounded-md border border-border bg-card" open={backtest.conflict_count === 0}>
              <summary className="cursor-pointer px-3 py-1.5 text-xs font-medium text-muted-foreground select-none">
                {backtest.matched > backtest.sample.length
                  ? `Latest ${backtest.sample.length} of ${backtest.matched} matched lines`
                  : `${plural(backtest.matched, "matched line")}`}
              </summary>
              <ul className="divide-y divide-border border-t border-border">
                {backtest.sample.map((l) => (
                  <HistoryRow key={l.id} line={l} accountLabels={accountLabels} />
                ))}
              </ul>
            </details>
          ) : null}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- match fields

export interface AccountOption {
  id: ID;
  label: string;
}

/** The part of a rule that decides which lines it matches. Shared by the rule dialog and the hold queue. */
export function RuleMatchFields({
  idPrefix,
  value,
  onChange,
  accounts,
  entityName,
  laneLimitCents,
  errors,
  showMatchField = false,
}: {
  idPrefix: string;
  value: RuleFormState;
  onChange: (patch: Partial<RuleFormState>) => void;
  accounts: AccountOption[];
  entityName: string;
  laneLimitCents: number | null;
  errors: Partial<Record<RuleField, string>>;
  showMatchField?: boolean;
}) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Field
        label="Pattern"
        htmlFor={`${idPrefix}-pattern`}
        error={errors.pattern}
        hint={value.match_type === "regex" ? "A regular expression, not case sensitive." : "Not case sensitive. Punctuation in the bank text is kept."}
        className={showMatchField ? undefined : "sm:col-span-2"}
      >
        <Input
          id={`${idPrefix}-pattern`}
          value={value.pattern}
          onChange={(e) => onChange({ pattern: e.target.value })}
          aria-invalid={Boolean(errors.pattern) || undefined}
          autoComplete="off"
          spellCheck={false}
          className="font-mono"
        />
      </Field>
      {showMatchField ? (
        <Field label="Look in" htmlFor={`${idPrefix}-match-field`}>
          <NativeSelect
            id={`${idPrefix}-match-field`}
            value={value.match_field}
            onChange={(e) => onChange({ match_field: e.target.value as RuleFormState["match_field"] })}
          >
            {(Object.keys(MATCH_FIELD_LABEL) as RuleFormState["match_field"][]).map((k) => (
              <option key={k} value={k}>
                {MATCH_FIELD_LABEL[k]}
              </option>
            ))}
          </NativeSelect>
        </Field>
      ) : null}
      <Field label="Match type" htmlFor={`${idPrefix}-match-type`}>
        <NativeSelect
          id={`${idPrefix}-match-type`}
          value={value.match_type}
          onChange={(e) => onChange({ match_type: e.target.value as RuleFormState["match_type"] })}
        >
          {(Object.keys(MATCH_TYPE_LABEL) as RuleFormState["match_type"][]).map((k) => (
            <option key={k} value={k}>
              {MATCH_TYPE_LABEL[k]}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Field label="Direction" htmlFor={`${idPrefix}-direction`}>
        <NativeSelect
          id={`${idPrefix}-direction`}
          value={value.direction}
          onChange={(e) => onChange({ direction: e.target.value as RuleFormState["direction"] })}
        >
          {(Object.keys(DIRECTION_LABEL) as RuleFormState["direction"][]).map((k) => (
            <option key={k} value={k}>
              {DIRECTION_LABEL[k]}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Field label="Amount from" htmlFor={`${idPrefix}-amount-min`} optional error={errors.amount}>
        <Input
          id={`${idPrefix}-amount-min`}
          value={value.amount_min}
          onChange={(e) => onChange({ amount_min: e.target.value })}
          inputMode="decimal"
          placeholder="No minimum"
          aria-invalid={Boolean(errors.amount) || undefined}
          className="num"
        />
      </Field>
      <Field label="Amount to" htmlFor={`${idPrefix}-amount-max`} optional>
        <Input
          id={`${idPrefix}-amount-max`}
          value={value.amount_max}
          onChange={(e) => onChange({ amount_max: e.target.value })}
          inputMode="decimal"
          placeholder="No maximum"
          aria-invalid={Boolean(errors.amount) || undefined}
          className="num"
        />
      </Field>
      <Field label="Applies to" htmlFor={`${idPrefix}-account`} error={errors.account} className="sm:col-span-2">
        <NativeSelect id={`${idPrefix}-account`} value={value.account_id} onChange={(e) => onChange({ account_id: e.target.value })}>
          <option value="">All accounts of {entityName}</option>
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              Only {a.label}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <div className="sm:col-span-2">
        <CheckRow id={`${idPrefix}-pre-approved`} checked={value.pre_approved} onChange={(v) => onChange({ pre_approved: v })}>
          <span className="font-medium">Pre-approved lane</span>
          <span className="block text-xs text-muted-foreground">
            {laneLimitCents === null
              ? `${entityName} has no auto-lane limit, so matching lines are still triaged one by one until a limit is set.`
              : `Matching lines under ${formatUsd(laneLimitCents)} are gathered into one group with a single Approve all click. Nothing is approved automatically.`}
          </span>
        </CheckRow>
      </div>
    </div>
  );
}
