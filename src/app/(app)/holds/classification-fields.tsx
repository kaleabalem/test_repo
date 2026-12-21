"use client";

import { useMemo } from "react";

import { Input } from "@/components/ui/input";
import { UNCLASSIFIED } from "@/lib/engine/rules";

import { Field, NativeSelect } from "../rules/form-bits";
import { categoryGroups, DETAIL_TOKENS_HINT } from "../rules/rule-logic";
import type { ClassificationInput, CoaOption, EntityView } from "./hold-logic";

/** The entity's active chart of accounts as a select. `Unclassified / Hold` is listed so it can be seen, never approved. */
export function CategorySelect({
  id,
  value,
  onChange,
  coa,
  invalid,
  disabled,
  placeholder = UNCLASSIFIED,
  "aria-label": ariaLabel,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  coa: CoaOption[];
  invalid?: boolean;
  disabled?: boolean;
  placeholder?: string;
  "aria-label"?: string;
}) {
  const groups = useMemo(() => categoryGroups(coa), [coa]);
  const known = value === "" || value === UNCLASSIFIED || groups.some((g) => g.names.includes(value));
  return (
    <NativeSelect
      id={id}
      value={value === "" ? UNCLASSIFIED : value}
      onChange={(e) => onChange(e.target.value)}
      aria-invalid={invalid || undefined}
      aria-label={ariaLabel}
      disabled={disabled}
    >
      <option value={UNCLASSIFIED}>{placeholder}</option>
      {known ? null : <option value={value}>{value} (not a usable category)</option>}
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
  );
}

export type ClassificationErrors = Partial<Record<"category" | "bucket" | "payee" | "detail", string>>;

/** Event, QBO category, bucket, payee and detail: the parts of one classification and its structured memo. */
export function ClassificationFields({
  idPrefix,
  value,
  onChange,
  entity,
  errors,
  splitOn = false,
}: {
  idPrefix: string;
  value: ClassificationInput;
  onChange: (patch: Partial<ClassificationInput>) => void;
  entity: EntityView;
  errors: ClassificationErrors;
  /** The category comes from the split rows instead. */
  splitOn?: boolean;
}) {
  return (
    <div className="grid grid-cols-2 gap-3">
      <Field label="Event or project" htmlFor={`${idPrefix}-event`} hint="Blank means GENERAL.">
        <Input
          id={`${idPrefix}-event`}
          value={value.event}
          onChange={(e) => onChange({ event: e.target.value })}
          list={`${idPrefix}-events`}
          autoComplete="off"
        />
        <datalist id={`${idPrefix}-events`}>
          {entity.events.map((v) => (
            <option key={v} value={v} />
          ))}
        </datalist>
      </Field>
      <Field
        label="QBO category"
        htmlFor={`${idPrefix}-category`}
        error={splitOn ? null : errors.category}
        hint={splitOn ? "Set on each split row below." : undefined}
      >
        <CategorySelect
          id={`${idPrefix}-category`}
          value={splitOn ? "" : value.category}
          onChange={(v) => onChange({ category: v })}
          coa={entity.coa}
          invalid={!splitOn && Boolean(errors.category)}
          disabled={splitOn}
          placeholder={splitOn ? "Split across categories" : UNCLASSIFIED}
        />
      </Field>
      <Field label="Bucket" htmlFor={`${idPrefix}-bucket`} error={errors.bucket}>
        <Input
          id={`${idPrefix}-bucket`}
          value={value.bucket}
          onChange={(e) => onChange({ bucket: e.target.value })}
          list={`${idPrefix}-buckets`}
          autoComplete="off"
          aria-invalid={Boolean(errors.bucket) || undefined}
          placeholder="TRAVEL"
        />
        <datalist id={`${idPrefix}-buckets`}>
          {entity.buckets.map((v) => (
            <option key={v} value={v} />
          ))}
        </datalist>
      </Field>
      <Field label="Payee" htmlFor={`${idPrefix}-payee`} error={errors.payee}>
        <Input
          id={`${idPrefix}-payee`}
          value={value.payee}
          onChange={(e) => onChange({ payee: e.target.value })}
          autoComplete="off"
          aria-invalid={Boolean(errors.payee) || undefined}
        />
      </Field>
      <Field label="Detail" htmlFor={`${idPrefix}-detail`} error={errors.detail} hint={DETAIL_TOKENS_HINT} className="col-span-2">
        <Input
          id={`${idPrefix}-detail`}
          value={value.detail}
          onChange={(e) => onChange({ detail: e.target.value })}
          autoComplete="off"
          aria-invalid={Boolean(errors.detail) || undefined}
        />
      </Field>
    </div>
  );
}
