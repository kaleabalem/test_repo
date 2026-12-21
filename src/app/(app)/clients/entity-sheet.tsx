"use client";

import { Pencil, Plus } from "lucide-react";
import { useState } from "react";

import { Callout } from "@/components/app/pill";
import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { DEFAULT_POSTING_RULES } from "@/lib/db/defaults";
import type { Entity } from "@/lib/db/types";
import { formatMoney, plural, toCents } from "@/lib/format";
import type { EntityInput } from "@/lib/services/registry";

import { createEntityAction, updateEntityAction } from "./actions";
import { FormGroup, SelectField, SwitchField, TextAreaField, TextField } from "./form-kit";
import { FormBody, FormOverlay } from "./form-shell";
import { BASIS_LABEL, EIN_LAST4, ENTITY_TYPE_LABEL, optionsOf, SUBSCRIPTION_LABEL } from "./options";

const TYPE_OPTIONS = optionsOf(ENTITY_TYPE_LABEL);
const SUBSCRIPTION_OPTIONS = optionsOf(SUBSCRIPTION_LABEL);
const BASIS_OPTIONS = optionsOf(BASIS_LABEL);
const BATCH_OPTIONS = [5, 6, 7, 8, 9, 10].map((n) => ({ value: String(n), label: `${n} lines` }));

function initial(entity: Entity | undefined, defaultBatchSize: number): EntityInput {
  const rules = { ...DEFAULT_POSTING_RULES, ...(entity?.posting_rules ?? {}) };
  const batch = entity ? rules.batch_size : defaultBatchSize;
  return {
    name: entity?.name ?? "",
    short_name: entity?.short_name ?? "",
    entity_type: entity?.entity_type ?? "operating_llc",
    qbo_company_name: entity?.qbo_company_name ?? "",
    qbo_subscription: entity?.qbo_subscription ?? "essentials",
    accounting_basis: entity?.accounting_basis ?? "cash",
    ein_last4: entity?.ein_last4 ?? "",
    is_excluded: entity?.is_excluded ?? false,
    exclusion_reason: entity?.exclusion_reason ?? "",
    recon_due_days: String(entity?.recon_due_days ?? 10),
    package_due_day: String(entity?.package_due_day ?? 20),
    blank_vendor_on_feed: rules.blank_vendor_on_feed,
    structured_memo: rules.structured_memo,
    stop_threshold: formatMoney(rules.stop_threshold_cents),
    auto_lane_under: rules.auto_lane_under_cents === null ? "" : formatMoney(rules.auto_lane_under_cents),
    personal_card_by_merchant: rules.personal_card_by_merchant,
    batch_size: String(Math.min(10, Math.max(5, batch))),
    posting_notes: rules.notes,
  };
}

type Errors = Partial<Record<keyof EntityInput, string>>;

function wholeIn(value: string, min: number, max: number): boolean {
  if (!/^\d+$/.test(value.trim())) return false;
  const n = Number(value);
  return n >= min && n <= max;
}

function validate(v: EntityInput): Errors {
  const e: Errors = {};
  if (!v.name.trim()) e.name = "Entity name is required.";
  if (!v.short_name.trim()) e.short_name = "Short name is required.";
  else if (v.short_name.trim().length > 24) e.short_name = "Keep it to 24 characters.";
  if (v.ein_last4.trim() && !EIN_LAST4.test(v.ein_last4.trim())) {
    e.ein_last4 = "Enter exactly the last 4 digits. Full EINs are never stored.";
  }
  if (v.is_excluded && !v.exclusion_reason.trim()) e.exclusion_reason = "Say why this entity is excluded.";
  if (!wholeIn(v.recon_due_days, 1, 60)) e.recon_due_days = "A whole number from 1 to 60.";
  if (!wholeIn(v.package_due_day, 1, 28)) e.package_due_day = "A day from 1 to 28.";
  const stop = toCents(v.stop_threshold);
  if (stop === null || stop <= 0) e.stop_threshold = "Enter a dollar amount, for example 25,000.";
  if (v.auto_lane_under.trim()) {
    const lane = toCents(v.auto_lane_under);
    if (lane === null || lane <= 0) e.auto_lane_under = "Enter a dollar amount, or leave it blank to turn the lane off.";
    else if (stop !== null && lane >= stop) e.auto_lane_under = "Must be lower than the stop threshold.";
  }
  return e;
}

/** Add an entity to a client, or edit an entity's settings and posting rules. */
export function EntitySheet({
  clientId,
  clientName,
  entity,
  accountCount = 0,
  defaultBatchSize,
}: {
  clientId: string;
  clientName: string;
  entity?: Entity;
  /** Accounts under the entity, for the note shown when it is being excluded. */
  accountCount?: number;
  /** The practice default, used for a new entity. */
  defaultBatchSize: number;
}) {
  return (
    <FormOverlay
      kind="sheet"
      trigger={
        entity ? (
          <Button variant="outline" size="sm" className="bg-card">
            <Pencil /> Edit entity
          </Button>
        ) : (
          <Button>
            <Plus /> Add entity
          </Button>
        )
      }
    >
      {(close) => (
        <EntityForm
          clientId={clientId}
          clientName={clientName}
          entity={entity}
          accountCount={accountCount}
          defaultBatchSize={defaultBatchSize}
          onDone={close}
        />
      )}
    </FormOverlay>
  );
}

function EntityForm({
  clientId,
  clientName,
  entity,
  accountCount,
  defaultBatchSize,
  onDone,
}: {
  clientId: string;
  clientName: string;
  entity?: Entity;
  accountCount: number;
  defaultBatchSize: number;
  onDone: () => void;
}) {
  const { pending, run } = useAction();
  const [v, setV] = useState<EntityInput>(() => initial(entity, defaultBatchSize));
  const [shortTouched, setShortTouched] = useState(Boolean(entity));
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const set = <K extends keyof EntityInput>(key: K, value: EntityInput[K]) => setV((prev) => ({ ...prev, [key]: value }));
  const errors = validate(v);
  // An identifier that is too long is flagged while it is being typed, before anything is sent.
  const shown: Errors = submitted ? errors : { ein_last4: v.ein_last4.trim().length > 4 ? errors.ein_last4 : undefined };
  const newlyExcluded = Boolean(entity) && !entity?.is_excluded && v.is_excluded;

  const submit = () => {
    setSubmitted(true);
    if (Object.keys(errors).length > 0) return;
    setError(null);
    if (entity) run(() => updateEntityAction(entity.id, v), { onDone, onError: setError });
    else run(() => createEntityAction(clientId, v), { onDone, onError: setError });
  };

  return (
    <FormBody
      title={entity ? `Edit ${entity.name}` : `Add entity to ${clientName}`}
      description="Every account, document, rule and report belongs to exactly one entity."
      submitLabel={entity ? "Save entity" : "Add entity"}
      pending={pending}
      error={error}
      onSubmit={submit}
      onCancel={onDone}
    >
      <FormGroup title="Entity">
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_160px]">
          <TextField
            label="Legal name"
            value={v.name}
            error={shown.name}
            autoComplete="off"
            onChange={(name) =>
              setV((prev) => ({
                ...prev,
                name,
                short_name: shortTouched ? prev.short_name : name.replace(/,?\s+(LLC|Inc\.?|Corp\.?|Co\.?)$/i, "").slice(0, 24),
              }))
            }
          />
          <TextField
            label="Short name"
            value={v.short_name}
            error={shown.short_name}
            hint="Shown in dense tables."
            autoComplete="off"
            onChange={(x) => {
              setShortTouched(true);
              set("short_name", x);
            }}
          />
        </div>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_160px]">
          <SelectField label="Entity type" value={v.entity_type} options={TYPE_OPTIONS} onChange={(x) => set("entity_type", x)} />
          <TextField
            label="EIN, last 4 only"
            value={v.ein_last4}
            error={shown.ein_last4}
            mono
            inputMode="numeric"
            autoComplete="off"
            placeholder="0000"
            prefix="..."
            className="[&_input]:pl-8"
            hint="Full EINs are never stored."
            onChange={(x) => set("ein_last4", x)}
          />
        </div>
      </FormGroup>

      <FormGroup title="QuickBooks Online">
        <TextField
          label="QBO company name"
          value={v.qbo_company_name}
          autoComplete="off"
          hint="Exactly as it appears in the QBO company switcher."
          onChange={(x) => set("qbo_company_name", x)}
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <SelectField
            label="Subscription"
            value={v.qbo_subscription}
            options={SUBSCRIPTION_OPTIONS}
            onChange={(x) => set("qbo_subscription", x)}
          />
          <SelectField label="Accounting basis" value={v.accounting_basis} options={BASIS_OPTIONS} onChange={(x) => set("accounting_basis", x)} />
        </div>
      </FormGroup>

      <FormGroup title="Close targets" description="These set the deadlines on the calendar and the close tracker.">
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField
            label="Reconciliation due"
            value={v.recon_due_days}
            error={shown.recon_due_days}
            mono
            inputMode="numeric"
            suffix="days"
            hint="Days after each account's statement close."
            onChange={(x) => set("recon_due_days", x)}
          />
          <TextField
            label="Monthly package due"
            value={v.package_due_day}
            error={shown.package_due_day}
            mono
            inputMode="numeric"
            suffix="of month"
            hint="Day of the following month, 1 to 28."
            onChange={(x) => set("package_due_day", x)}
          />
        </div>
      </FormGroup>

      <FormGroup title="Excluded / Non-LLC">
        <SwitchField
          label="Exclude this entity from closes"
          hint="For a separate foundation or anything that keeps its own books. It stays visible here and is never swept into a close, a total or the Combined View."
          checked={v.is_excluded}
          onChange={(on) => set("is_excluded", on)}
        />
        {v.is_excluded ? (
          <TextField
            label="Reason"
            value={v.exclusion_reason}
            error={shown.exclusion_reason}
            autoComplete="off"
            placeholder="Separate 501(c)(3) with its own books."
            onChange={(x) => set("exclusion_reason", x)}
          />
        ) : null}
        {newlyExcluded ? (
          <Callout tone="warn" title="This takes the entity out of every close">
            {accountCount > 0
              ? `Its ${plural(accountCount, "account")} will leave the close tracker, the calendar and all totals.`
              : "It will leave the close tracker, the calendar and all totals."}{" "}
            Nothing is deleted, and you can include it again later.
          </Callout>
        ) : null}
      </FormGroup>

      <FormGroup
        title="Posting rules"
        description="This entity's QBO conventions. They guide the classifier and the Claude for Chrome instructions. Nothing posts without your approval."
      >
        <SwitchField
          label="Keep Vendor/Payee blank on feed lines"
          hint="The payee goes in the memo instead."
          checked={v.blank_vendor_on_feed}
          onChange={(on) => set("blank_vendor_on_feed", on)}
        />
        <SwitchField
          label="Enforce the structured memo"
          hint={
            <>
              Every memo follows <span className="num text-[11px]">EVENT | BUCKET | PAYEE | DETAIL || bank text</span>.
            </>
          }
          checked={v.structured_memo}
          onChange={(on) => set("structured_memo", on)}
        />
        <SwitchField
          label="Categorize personal card charges by merchant"
          hint="When off, personal card charges default to Owner Draws."
          checked={v.personal_card_by_merchant}
          onChange={(on) => set("personal_card_by_merchant", on)}
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField
            label="Stop threshold for unknown payees"
            value={v.stop_threshold}
            error={shown.stop_threshold}
            mono
            inputMode="decimal"
            prefix="$"
            hint="Unknown payees or receipts at or above this always stop for you. Usually $25,000."
            onChange={(x) => set("stop_threshold", x)}
          />
          <TextField
            label="Auto lane under"
            value={v.auto_lane_under}
            error={shown.auto_lane_under}
            mono
            inputMode="decimal"
            prefix="$"
            placeholder="Off"
            hint="Same-day, same-amount charges under this join the pre-approved lane. Usually $500. Blank turns it off."
            onChange={(x) => set("auto_lane_under", x)}
          />
        </div>
        <SelectField
          label="Claude for Chrome batch size"
          value={v.batch_size}
          options={BATCH_OPTIONS}
          hint="Lines per execution batch, 5 to 10."
          onChange={(x) => set("batch_size", x)}
          className="sm:max-w-[calc(50%-0.375rem)]"
        />
        <TextAreaField
          label="Posting notes"
          value={v.posting_notes}
          rows={3}
          hint="Free-form conventions for this entity. They are added to the classifier and Chrome instructions."
          onChange={(x) => set("posting_notes", x)}
        />
      </FormGroup>
    </FormBody>
  );
}
