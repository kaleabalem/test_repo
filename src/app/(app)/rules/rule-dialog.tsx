"use client";

import { useMemo, useState } from "react";

import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { ID, StandingRule } from "@/lib/db/types";

import { createRuleAction, updateRuleAction } from "./actions";
import { Field, NativeSelect } from "./form-bits";
import { BacktestPanel, RuleMatchFields, useBacktest, useRuleHistory } from "./rule-fields";
import {
  BLANK_RULE_FORM,
  categoryGroups,
  DETAIL_TOKENS_HINT,
  ruleBlockers,
  ruleFormFrom,
  ruleInputFrom,
  ruleMemoExample,
  type RuleEntityView,
  type RuleField,
  type RuleFormState,
} from "./rule-logic";

const FIELD_ID: Record<RuleField, string> = {
  name: "rule-name",
  pattern: "rule-pattern",
  amount: "rule-amount-min",
  account: "rule-account",
  target_category: "rule-category",
  bucket: "rule-bucket",
  payee_label: "rule-payee",
  detail_template: "rule-detail",
};

function RuleForm({
  entity,
  rule,
  initial,
  onClose,
}: {
  entity: RuleEntityView;
  rule: StandingRule | null;
  initial: RuleFormState | null;
  onClose: () => void;
}) {
  const [form, setForm] = useState<RuleFormState>(() => (rule ? ruleFormFrom(rule) : (initial ?? BLANK_RULE_FORM)));
  const [confirmed, setConfirmed] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const { pending, run } = useAction();

  const input = useMemo(() => ruleInputFrom(form), [form]);
  const history = useRuleHistory(entity.id, true);
  const backtest = useBacktest(entity.id, input, history.lines);
  const accountLabels = useMemo(() => Object.fromEntries(entity.accounts.map((a) => [a.id, a.label])) as Record<ID, string>, [entity.accounts]);
  const groups = useMemo(() => categoryGroups(entity.coa), [entity.coa]);

  const blockers = ruleBlockers(input, { coaNames: entity.coa.map((a) => a.name), accountIds: entity.accounts.map((a) => a.id) });
  const errors: Partial<Record<RuleField, string>> = {};
  if (attempted) for (const b of blockers) errors[b.field] ??= b.message;
  const needsConfirm = Boolean(backtest && backtest.conflict_count > 0);
  const example = backtest?.sample[0] ?? null;

  const patch = (p: Partial<RuleFormState>) => {
    setForm((f) => ({ ...f, ...p }));
    // A changed rule has a different backtest: the confirmation has to be given again.
    setConfirmed(false);
  };

  function save() {
    setAttempted(true);
    if (blockers.length > 0) {
      document.getElementById(FIELD_ID[blockers[0].field])?.focus();
      return;
    }
    if (needsConfirm && !confirmed) {
      document.getElementById("rule-confirm-conflicts")?.focus();
      return;
    }
    run(() => (rule ? updateRuleAction(rule.id, input, confirmed) : createRuleAction(entity.id, input, confirmed)), { onDone: onClose });
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
      className="contents"
    >
      <DialogHeader>
        <DialogTitle>{rule ? "Edit standing rule" : "New standing rule"}</DialogTitle>
        <DialogDescription>
          For {entity.name} only. A rule suggests a category and memo for matching lines. Every line still waits for your approval.
        </DialogDescription>
      </DialogHeader>

      <div className="scroll-thin -mx-4 max-h-[62vh] space-y-5 overflow-y-auto px-4 py-1">
        <Field label="Rule name" htmlFor="rule-name" error={errors.name}>
          <Input
            id="rule-name"
            value={form.name}
            onChange={(e) => patch({ name: e.target.value })}
            aria-invalid={Boolean(errors.name) || undefined}
            autoComplete="off"
            placeholder="Monthly bank service fee"
          />
        </Field>

        <fieldset className="space-y-3">
          <legend className="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">Which lines it matches</legend>
          <RuleMatchFields
            idPrefix="rule"
            value={form}
            onChange={patch}
            accounts={entity.accounts}
            entityName={entity.short_name}
            laneLimitCents={entity.auto_lane_under_cents}
            errors={errors}
            showMatchField
          />
        </fieldset>

        <fieldset className="space-y-3">
          <legend className="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">What it assigns</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="QBO category" htmlFor="rule-category" error={errors.target_category} className="sm:col-span-2">
              <NativeSelect
                id="rule-category"
                value={form.target_category}
                onChange={(e) => patch({ target_category: e.target.value })}
                aria-invalid={Boolean(errors.target_category) || undefined}
              >
                <option value="">Choose a category</option>
                {form.target_category && !entity.coa.some((a) => a.name === form.target_category) ? (
                  <option value={form.target_category}>{form.target_category} (not in the chart of accounts)</option>
                ) : null}
                {groups.map((g) => (
                  <optgroup key={g.type} label={g.type}>
                    {g.names.map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </NativeSelect>
            </Field>
            <Field label="Event or project" htmlFor="rule-event" hint="Blank means GENERAL.">
              <Input id="rule-event" value={form.event} onChange={(e) => patch({ event: e.target.value })} list="rule-events" autoComplete="off" />
              <datalist id="rule-events">
                {entity.events.map((v) => (
                  <option key={v} value={v} />
                ))}
              </datalist>
            </Field>
            <Field label="Bucket" htmlFor="rule-bucket" error={errors.bucket}>
              <Input
                id="rule-bucket"
                value={form.bucket}
                onChange={(e) => patch({ bucket: e.target.value })}
                list="rule-buckets"
                autoComplete="off"
                aria-invalid={Boolean(errors.bucket) || undefined}
              />
              <datalist id="rule-buckets">
                {entity.buckets.map((v) => (
                  <option key={v} value={v} />
                ))}
              </datalist>
            </Field>
            <Field label="Payee" htmlFor="rule-payee" error={errors.payee_label}>
              <Input
                id="rule-payee"
                value={form.payee_label}
                onChange={(e) => patch({ payee_label: e.target.value })}
                autoComplete="off"
                aria-invalid={Boolean(errors.payee_label) || undefined}
              />
            </Field>
            <Field label="Detail" htmlFor="rule-detail" error={errors.detail_template} hint={DETAIL_TOKENS_HINT}>
              <Input
                id="rule-detail"
                value={form.detail_template}
                onChange={(e) => patch({ detail_template: e.target.value })}
                autoComplete="off"
                aria-invalid={Boolean(errors.detail_template) || undefined}
              />
            </Field>
          </div>
          <div>
            <div className="mb-1 text-xs font-medium text-muted-foreground">
              Memo on a matching line{example ? "" : " (example)"}
            </div>
            <div data-testid="rule-memo-example" className="rounded-md border border-border bg-muted/50 px-2.5 py-1.5 font-mono text-xs break-words">
              {ruleMemoExample(form, example)}
            </div>
          </div>
        </fieldset>

        <BacktestPanel
          backtest={backtest}
          loading={history.loading}
          error={history.error}
          entityName={entity.short_name}
          targetCategory={form.target_category}
          accountLabels={accountLabels}
          confirmId="rule-confirm-conflicts"
          confirmed={confirmed}
          onConfirm={setConfirmed}
          confirmInvalid={attempted && needsConfirm && !confirmed}
        />
      </div>

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={pending}>
          Cancel
        </Button>
        <Button type="submit" disabled={pending}>
          {pending ? "Saving..." : rule ? "Save changes" : "Create rule"}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Create or edit one standing rule of one entity, with a live backtest over that entity's past lines. */
export function RuleDialog({
  entity,
  rule = null,
  initial = null,
  open,
  onOpenChange,
}: {
  entity: RuleEntityView;
  rule?: StandingRule | null;
  initial?: RuleFormState | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        {open ? <RuleForm entity={entity} rule={rule} initial={initial} onClose={() => onOpenChange(false)} /> : null}
      </DialogContent>
    </Dialog>
  );
}
