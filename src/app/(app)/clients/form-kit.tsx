"use client";

import { CircleAlert } from "lucide-react";
import { useId } from "react";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

import type { Option } from "./options";

/**
 * Small form pieces shared by the registry and settings forms: a labeled
 * field with a hint and an inline error, a select, a switch row and a titled
 * group. Compact on purpose, so a whole entity fits in one sheet.
 */

export function FormGroup({
  title,
  description,
  className,
  children,
}: {
  title: string;
  description?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <fieldset className={cn("space-y-3", className)}>
      <legend className="mb-2 w-full border-b border-border pb-1.5">
        <span className="text-xs font-semibold tracking-wide text-foreground uppercase">{title}</span>
        {description ? <span className="mt-0.5 block text-xs font-normal text-muted-foreground">{description}</span> : null}
      </legend>
      {children}
    </fieldset>
  );
}

export function Field({
  label,
  htmlFor,
  hint,
  error,
  className,
  children,
}: {
  label: string;
  htmlFor: string;
  hint?: React.ReactNode;
  error?: string | null;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={cn("min-w-0 space-y-1.5", className)}>
      <Label htmlFor={htmlFor} className="text-xs text-foreground/80">
        {label}
      </Label>
      {children}
      {error ? (
        <p id={`${htmlFor}-error`} role="alert" className="text-xs font-medium text-bad">
          {error}
        </p>
      ) : hint ? (
        <p className="text-xs text-muted-foreground">{hint}</p>
      ) : null}
    </div>
  );
}

export function TextField({
  label,
  value,
  onChange,
  hint,
  error,
  className,
  mono = false,
  prefix,
  suffix,
  ...props
}: Omit<React.ComponentProps<"input">, "value" | "onChange" | "prefix"> & {
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint?: React.ReactNode;
  error?: string | null;
  /** Figures and identifiers use the tabular monospace face. */
  mono?: boolean;
  prefix?: string;
  suffix?: string;
}) {
  const auto = useId();
  const id = props.id ?? auto;
  const input = (
    <Input
      {...props}
      id={id}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      aria-invalid={error ? true : undefined}
      aria-describedby={error ? `${id}-error` : undefined}
      className={cn("bg-card", mono && "num", prefix && "pl-6", suffix && "pr-12")}
    />
  );
  return (
    <Field label={label} htmlFor={id} hint={hint} error={error} className={className}>
      {prefix || suffix ? (
        <div className="relative">
          {prefix ? (
            <span className="num pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-sm text-muted-foreground">
              {prefix}
            </span>
          ) : null}
          {input}
          {suffix ? (
            <span className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-xs text-muted-foreground">
              {suffix}
            </span>
          ) : null}
        </div>
      ) : (
        input
      )}
    </Field>
  );
}

export function TextAreaField({
  label,
  value,
  onChange,
  hint,
  error,
  className,
  ...props
}: Omit<React.ComponentProps<"textarea">, "value" | "onChange"> & {
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint?: React.ReactNode;
  error?: string | null;
}) {
  const auto = useId();
  const id = props.id ?? auto;
  return (
    <Field label={label} htmlFor={id} hint={hint} error={error} className={className}>
      <Textarea
        {...props}
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={error ? true : undefined}
        className="min-h-20 bg-card"
      />
    </Field>
  );
}

export function SelectField({
  label,
  value,
  onChange,
  options,
  hint,
  className,
  disabled,
  id: givenId,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: Option[];
  hint?: React.ReactNode;
  className?: string;
  disabled?: boolean;
  id?: string;
}) {
  const auto = useId();
  const id = givenId ?? auto;
  return (
    <Field label={label} htmlFor={id} hint={hint} className={className}>
      <Select value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger id={id} className="w-full bg-card">
          <SelectValue />
        </SelectTrigger>
        <SelectContent position="popper" align="start">
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}

/** A switch with its label and a one-line explanation of what turning it on does. */
export function SwitchField({
  label,
  hint,
  checked,
  onChange,
  disabled,
  className,
  id: givenId,
}: {
  label: string;
  hint?: React.ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  className?: string;
  id?: string;
}) {
  const auto = useId();
  const id = givenId ?? auto;
  return (
    <div className={cn("flex items-start justify-between gap-4 rounded-lg border border-border bg-card px-3 py-2.5", className)}>
      <div className="min-w-0">
        <Label htmlFor={id} className="text-[13px] leading-snug">
          {label}
        </Label>
        {hint ? <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p> : null}
      </div>
      <Switch id={id} checked={checked} onCheckedChange={onChange} disabled={disabled} className="mt-0.5" />
    </div>
  );
}

/** The server's reason a save was refused, shown above the form buttons. */
export function FormError({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <div role="alert" className="flex items-start gap-2 rounded-lg border border-bad-line bg-bad-soft px-3 py-2 text-[13px] text-bad">
      <CircleAlert className="mt-0.5 size-4 shrink-0" />
      <span>{message}</span>
    </div>
  );
}
