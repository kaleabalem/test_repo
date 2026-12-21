"use client";

import { Pencil, Plus } from "lucide-react";
import { useState } from "react";

import { Callout } from "@/components/app/pill";
import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import type { Account } from "@/lib/db/types";
import type { AccountInput } from "@/lib/services/registry";

import { createAccountAction, updateAccountAction } from "./actions";
import { FormGroup, SelectField, SwitchField, TextField } from "./form-kit";
import { FormBody, FormOverlay } from "./form-shell";
import { ACCOUNT_LAST4, ACCOUNT_TYPE_LABEL, CURRENCIES, FEED_STATUS_LABEL, optionsOf } from "./options";

const TYPE_OPTIONS = optionsOf(ACCOUNT_TYPE_LABEL);
const FEED_OPTIONS = optionsOf(FEED_STATUS_LABEL);

function initial(account?: Account): AccountInput {
  return {
    name: account?.name ?? "",
    institution: account?.institution ?? "",
    account_type: account?.account_type ?? "checking",
    currency: account?.currency ?? "USD",
    account_mask: account?.account_mask ?? "",
    qbo_account_name: account?.qbo_account_name ?? "",
    statement_close_day: String(account?.statement_close_day ?? 31),
    is_excluded: account?.is_excluded ?? false,
    exclusion_reason: account?.exclusion_reason ?? "",
    feed_status: account?.feed_status ?? "ok",
    feed_error_code: account?.feed_error_code ?? "",
    is_active: account?.is_active ?? true,
  };
}

type Errors = Partial<Record<keyof AccountInput, string>>;

function validate(v: AccountInput): Errors {
  const e: Errors = {};
  if (!v.name.trim()) e.name = "Account name is required.";
  if (!ACCOUNT_LAST4.test(v.account_mask.trim())) {
    e.account_mask = "Enter exactly the last 4 characters. Full account numbers are never stored.";
  }
  const day = v.statement_close_day.trim();
  if (!/^\d+$/.test(day) || Number(day) < 1 || Number(day) > 31) e.statement_close_day = "A day from 1 to 31.";
  if (v.is_excluded && !v.exclusion_reason.trim()) e.exclusion_reason = "Say why this account is excluded.";
  return e;
}

/** Add an account to an entity, or edit an account's settings. */
export function AccountDialog({
  entityId,
  entityName,
  entityExcluded = false,
  account,
}: {
  entityId: string;
  entityName: string;
  entityExcluded?: boolean;
  account?: Account;
}) {
  return (
    <FormOverlay
      trigger={
        account ? (
          <Button variant="ghost" size="sm" aria-label={`Edit ${account.name} ...${account.account_mask}`}>
            <Pencil /> Edit
          </Button>
        ) : (
          <Button variant="outline" size="sm" className="bg-card">
            <Plus /> Add account
          </Button>
        )
      }
    >
      {(close) => (
        <AccountForm entityId={entityId} entityName={entityName} entityExcluded={entityExcluded} account={account} onDone={close} />
      )}
    </FormOverlay>
  );
}

function AccountForm({
  entityId,
  entityName,
  entityExcluded,
  account,
  onDone,
}: {
  entityId: string;
  entityName: string;
  entityExcluded: boolean;
  account?: Account;
  onDone: () => void;
}) {
  const { pending, run } = useAction();
  const [v, setV] = useState<AccountInput>(() => initial(account));
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const set = <K extends keyof AccountInput>(key: K, value: AccountInput[K]) => setV((prev) => ({ ...prev, [key]: value }));
  const errors = validate(v);
  // An identifier that is too long is flagged while it is being typed, before anything is sent.
  const shown: Errors = submitted ? errors : { account_mask: v.account_mask.trim().length > 4 ? errors.account_mask : undefined };
  const feedHasCode = v.feed_status === "error" || v.feed_status === "disconnected";
  const currencies = CURRENCIES.includes(v.currency as (typeof CURRENCIES)[number]) ? [...CURRENCIES] : [v.currency, ...CURRENCIES];

  const submit = () => {
    setSubmitted(true);
    if (Object.keys(errors).length > 0) return;
    setError(null);
    if (account) run(() => updateAccountAction(account.id, v), { onDone, onError: setError });
    else run(() => createAccountAction(entityId, v), { onDone, onError: setError });
  };

  return (
    <FormBody
      title={account ? `Edit ${account.name} ...${account.account_mask}` : "Add account"}
      description={
        <>
          Belongs to <span className="font-medium text-foreground">{entityName}</span> and to no other entity.
        </>
      }
      submitLabel={account ? "Save account" : "Add account"}
      pending={pending}
      error={error}
      onSubmit={submit}
      onCancel={onDone}
    >
      <FormGroup title="Account">
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField label="Account name" value={v.name} error={shown.name} autoComplete="off" onChange={(x) => set("name", x)} />
          <TextField label="Institution" value={v.institution} autoComplete="off" onChange={(x) => set("institution", x)} />
          <SelectField label="Type" value={v.account_type} options={TYPE_OPTIONS} onChange={(x) => set("account_type", x)} />
          <SelectField
            label="Currency"
            value={v.currency}
            options={currencies.map((c) => ({ value: c, label: c }))}
            onChange={(x) => set("currency", x)}
          />
          <TextField
            label="Account number, last 4 only"
            value={v.account_mask}
            error={shown.account_mask}
            mono
            autoComplete="off"
            placeholder="0000"
            prefix="..."
            className="[&_input]:pl-8"
            hint="Full account numbers are never stored."
            onChange={(x) => set("account_mask", x)}
          />
          <TextField
            label="Statement close day"
            value={v.statement_close_day}
            error={shown.statement_close_day}
            mono
            inputMode="numeric"
            hint="1 to 31. Use 31 for month end."
            onChange={(x) => set("statement_close_day", x)}
          />
        </div>
      </FormGroup>

      <FormGroup title="QuickBooks Online">
        <TextField
          label="QBO account name"
          value={v.qbo_account_name}
          autoComplete="off"
          hint="The register name in QBO, used to match exports and to spot transfers."
          onChange={(x) => set("qbo_account_name", x)}
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <SelectField label="Bank feed status" value={v.feed_status} options={FEED_OPTIONS} onChange={(x) => set("feed_status", x)} />
          {feedHasCode ? (
            <TextField
              label="Feed error code"
              value={v.feed_error_code}
              mono
              autoComplete="off"
              placeholder="377"
              hint="The code QBO shows on the feed."
              onChange={(x) => set("feed_error_code", x)}
            />
          ) : null}
        </div>
      </FormGroup>

      <FormGroup title="In the close">
        <SwitchField
          label="Active"
          hint="Turn off when the account is closed. It stays in the registry and drops out of closes from here on."
          checked={v.is_active}
          onChange={(on) => set("is_active", on)}
        />
        <SwitchField
          label="Excluded / Non-LLC"
          hint="For a blocked trust or any account that is not the entity's to reconcile. Shown here, never swept into a close or a total."
          checked={v.is_excluded}
          onChange={(on) => set("is_excluded", on)}
        />
        {v.is_excluded ? (
          <TextField
            label="Reason"
            value={v.exclusion_reason}
            error={shown.exclusion_reason}
            autoComplete="off"
            placeholder="Blocked trust held by the trustee."
            onChange={(x) => set("exclusion_reason", x)}
          />
        ) : null}
        {entityExcluded ? (
          <Callout tone="idle">
            {entityName} is excluded, so this account is left out of closes whatever is set here.
          </Callout>
        ) : null}
      </FormGroup>
    </FormBody>
  );
}
