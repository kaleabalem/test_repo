"use client";

import { useState } from "react";

import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import type { AppSettings } from "@/lib/db/types";
import type { SettingsInput } from "@/lib/services/registry";

import { FormError, SelectField, TextField } from "../clients/form-kit";

import { updateSettingsAction } from "./actions";

/** Common zones for a US practice with touring clients. The saved zone is always offered, even when it is not listed here. */
const TIMEZONES: { value: string; label: string }[] = [
  { value: "America/New_York", label: "Eastern (New York)" },
  { value: "America/Chicago", label: "Central (Chicago)" },
  { value: "America/Denver", label: "Mountain (Denver)" },
  { value: "America/Phoenix", label: "Mountain, no DST (Phoenix)" },
  { value: "America/Los_Angeles", label: "Pacific (Los Angeles)" },
  { value: "America/Anchorage", label: "Alaska (Anchorage)" },
  { value: "Pacific/Honolulu", label: "Hawaii (Honolulu)" },
  { value: "America/Toronto", label: "Eastern (Toronto)" },
  { value: "America/Vancouver", label: "Pacific (Vancouver)" },
  { value: "America/Mexico_City", label: "Mexico City" },
  { value: "Europe/London", label: "London" },
  { value: "Europe/Paris", label: "Paris" },
  { value: "Europe/Berlin", label: "Berlin" },
  { value: "Europe/Amsterdam", label: "Amsterdam" },
  { value: "Europe/Stockholm", label: "Stockholm" },
  { value: "Asia/Dubai", label: "Dubai" },
  { value: "Asia/Tokyo", label: "Tokyo" },
  { value: "Australia/Sydney", label: "Sydney" },
  { value: "UTC", label: "UTC" },
];

const DIGEST_OPTIONS = [
  { value: "off", label: "Off" },
  { value: "daily", label: "Daily" },
  { value: "weekly", label: "Weekly" },
];

const BATCH_OPTIONS = [5, 6, 7, 8, 9, 10].map((n) => ({ value: String(n), label: `${n} lines` }));
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function initial(s: AppSettings): SettingsInput {
  return {
    practice_name: s.practice_name,
    timezone: s.timezone,
    unanswered_days: String(s.unanswered_days),
    digest_frequency: s.digest_frequency,
    digest_email: s.digest_email ?? "",
    default_batch_size: String(Math.min(10, Math.max(5, s.default_batch_size))),
    date_window_days: String(s.date_window_days),
  };
}

type Errors = Partial<Record<keyof SettingsInput, string>>;

function wholeIn(value: string, min: number, max: number): boolean {
  if (!/^\d+$/.test(value.trim())) return false;
  const n = Number(value);
  return n >= min && n <= max;
}

function validate(v: SettingsInput): Errors {
  const e: Errors = {};
  if (!v.practice_name.trim()) e.practice_name = "Practice name is required.";
  if (!wholeIn(v.unanswered_days, 1, 90)) e.unanswered_days = "A whole number from 1 to 90.";
  if (!wholeIn(v.date_window_days, 0, 10)) e.date_window_days = "A whole number from 0 to 10.";
  const email = v.digest_email.trim();
  if (email && !EMAIL.test(email)) e.digest_email = "That does not look like an email address.";
  else if (!email && v.digest_frequency !== "off") e.digest_email = "Add an address, or turn the digest off.";
  return e;
}

/** Practice-wide settings. Read-only for anyone but the principal. */
export function SettingsForm({
  settings,
  canEdit,
  suggestedDigestEmail,
}: {
  settings: AppSettings;
  canEdit: boolean;
  /** The principal's own sign-in address, offered while a new practice has a digest schedule and no address. */
  suggestedDigestEmail?: string;
}) {
  const { pending, run } = useAction();
  const [saved, setSaved] = useState<SettingsInput>(() => initial(settings));
  // Offered, not stored: the form shows unsaved changes until the principal saves.
  const [v, setV] = useState<SettingsInput>(() =>
    canEdit && suggestedDigestEmail && !saved.digest_email && saved.digest_frequency !== "off"
      ? { ...saved, digest_email: suggestedDigestEmail }
      : saved,
  );
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const set = <K extends keyof SettingsInput>(key: K, value: SettingsInput[K]) => setV((prev) => ({ ...prev, [key]: value }));
  const errors = validate(v);
  const shown = submitted ? errors : {};
  const dirty = (Object.keys(v) as (keyof SettingsInput)[]).some((k) => v[k] !== saved[k]);
  const zones = TIMEZONES.some((z) => z.value === v.timezone) ? TIMEZONES : [{ value: v.timezone, label: v.timezone }, ...TIMEZONES];

  const submit = () => {
    setSubmitted(true);
    if (Object.keys(errors).length > 0) return;
    setError(null);
    run(() => updateSettingsAction(v), {
      onError: setError,
      onDone: () => {
        setSaved(v);
        setSubmitted(false);
      },
    });
  };

  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <fieldset disabled={!canEdit || pending} className="grid gap-x-4 gap-y-4 px-4 py-4 sm:grid-cols-2 xl:grid-cols-3">
        <TextField
          label="Practice name"
          value={v.practice_name}
          error={shown.practice_name}
          autoComplete="off"
          hint="Shown on packages and in emails."
          onChange={(x) => set("practice_name", x)}
        />
        <SelectField
          label="Timezone"
          value={v.timezone}
          options={zones.map((z) => ({ value: z.value, label: z.value === z.label ? z.label : `${z.label}, ${z.value}` }))}
          hint="Sets what counts as today for deadlines, the calendar and the digest."
          disabled={!canEdit || pending}
          onChange={(x) => set("timezone", x)}
        />
        <TextField
          label="Unanswered client items"
          value={v.unanswered_days}
          error={shown.unanswered_days}
          mono
          inputMode="numeric"
          suffix="days"
          hint="A client question older than this raises a reminder."
          onChange={(x) => set("unanswered_days", x)}
        />
        <SelectField
          label="Digest email"
          value={v.digest_frequency}
          options={DIGEST_OPTIONS}
          hint="Overdue recons, missing statements and unanswered items. It only ever goes to the practice."
          disabled={!canEdit || pending}
          onChange={(x) => set("digest_frequency", x)}
        />
        <TextField
          label="Send the digest to"
          type="email"
          inputMode="email"
          value={v.digest_email}
          error={shown.digest_email}
          autoComplete="off"
          placeholder="you@yourpractice.com"
          hint={
            v.digest_frequency === "off"
              ? "Not used while the digest is off."
              : !saved.digest_email && suggestedDigestEmail && v.digest_email === suggestedDigestEmail
                ? "Filled in from your sign-in address. Save to keep it."
                : "One address at the practice."
          }
          onChange={(x) => set("digest_email", x)}
        />
        <SelectField
          label="Default batch size"
          value={v.default_batch_size}
          options={BATCH_OPTIONS}
          hint="Lines per Claude for Chrome batch for a new entity. Each entity can set its own."
          disabled={!canEdit || pending}
          onChange={(x) => set("default_batch_size", x)}
        />
        <TextField
          label="Tie-out date window"
          value={v.date_window_days}
          error={shown.date_window_days}
          mono
          inputMode="numeric"
          suffix="days"
          hint="How many days apart a statement line and its QBO line may post and still match. 0 means same day only."
          onChange={(x) => set("date_window_days", x)}
        />
      </fieldset>

      <div className="flex flex-col gap-3 border-t border-border bg-muted/50 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 text-xs text-muted-foreground">
          {error ? (
            <FormError message={error} />
          ) : !canEdit ? (
            "Only the principal can change practice settings."
          ) : dirty ? (
            "You have unsaved changes."
          ) : (
            "Every change is recorded in the audit log."
          )}
        </div>
        {canEdit ? (
          <div className="flex shrink-0 gap-2">
            <Button
              type="button"
              variant="outline"
              className="bg-card"
              disabled={!dirty || pending}
              onClick={() => {
                setV(saved);
                setSubmitted(false);
                setError(null);
              }}
            >
              Discard
            </Button>
            <Button type="submit" disabled={!dirty || pending}>
              {pending ? "Saving..." : "Save settings"}
            </Button>
          </div>
        ) : null}
      </div>
    </form>
  );
}
