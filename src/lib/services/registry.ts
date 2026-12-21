import "server-only";

import { audit } from "@/lib/audit";
import type { SessionUser } from "@/lib/auth";
import type { Store } from "@/lib/db";
import { DEFAULT_POSTING_RULES, withDefaults } from "@/lib/db/defaults";
import type { Account, AccountType, AppSettings, Client, Entity, EntityType, ID, Period, PostingRules } from "@/lib/db/types";
import { packageDueOn, reconDueOn } from "@/lib/engine/close";
import { formatUsd, noEmDash, toCents } from "@/lib/format";

import { refreshCloseStatus } from "./close";

/**
 * Client, entity and account registry, plus the practice settings.
 *
 * Every function here validates untrusted form input on the server, writes
 * through the store and appends an audit entry. Nothing is ever deleted:
 * clients are archived, accounts are deactivated, entities and accounts are
 * flagged Excluded / Non-LLC with a reason.
 *
 * Identifiers: only the last 4 characters of an EIN or account number are
 * accepted. Longer input is rejected, never truncated, so a full number can
 * not be stored by accident. Error messages never echo the rejected value.
 */

// ---------------------------------------------------------------- form shapes

/** Values as the forms send them: text and switches. Numbers and dollars arrive as text and are parsed here. */
export interface ClientInput {
  name: string;
  code: string;
  kind: string;
  music_modules_enabled: boolean;
  primary_contact_name: string;
  primary_contact_email: string;
  manager_name: string;
  manager_email: string;
  bookkeeper_name: string;
  bookkeeper_email: string;
  notes: string;
}

export interface EntityInput {
  name: string;
  short_name: string;
  entity_type: string;
  qbo_company_name: string;
  qbo_subscription: string;
  accounting_basis: string;
  ein_last4: string;
  is_excluded: boolean;
  exclusion_reason: string;
  recon_due_days: string;
  package_due_day: string;
  blank_vendor_on_feed: boolean;
  structured_memo: boolean;
  /** Dollars. */
  stop_threshold: string;
  /** Dollars. Blank turns the auto lane off. */
  auto_lane_under: string;
  personal_card_by_merchant: boolean;
  batch_size: string;
  posting_notes: string;
}

export interface AccountInput {
  name: string;
  institution: string;
  account_type: string;
  currency: string;
  account_mask: string;
  qbo_account_name: string;
  statement_close_day: string;
  is_excluded: boolean;
  exclusion_reason: string;
  feed_status: string;
  feed_error_code: string;
  is_active: boolean;
}

export interface SettingsInput {
  practice_name: string;
  timezone: string;
  unanswered_days: string;
  digest_frequency: string;
  digest_email: string;
  default_batch_size: string;
  date_window_days: string;
}

// ---------------------------------------------------------------- allowed values

const CLIENT_KINDS: Record<Client["kind"], true> = { touring_artist: true, business: true, individual: true };
const ENTITY_TYPES: Record<EntityType, true> = {
  operating_llc: true,
  touring_llc: true,
  studio_llc: true,
  foundation: true,
  individual: true,
  other: true,
};
const SUBSCRIPTIONS: Record<Entity["qbo_subscription"], true> = {
  simple_start: true,
  essentials: true,
  plus: true,
  advanced: true,
  ledger: true,
  none: true,
};
const BASES: Record<Entity["accounting_basis"], true> = { cash: true, accrual: true };
const ACCOUNT_TYPES: Record<AccountType, true> = {
  checking: true,
  savings: true,
  credit_card: true,
  wallet: true,
  loan: true,
  other: true,
};
const FEED_STATUSES: Record<Account["feed_status"], true> = { ok: true, error: true, disconnected: true, manual: true };
const DIGEST_FREQUENCIES: Record<AppSettings["digest_frequency"], true> = { off: true, daily: true, weekly: true };

export const BATCH_SIZE_MIN = 5;
export const BATCH_SIZE_MAX = 10;

// ---------------------------------------------------------------- parsing

type Raw = Record<string, unknown>;

function asRecord(raw: unknown): Raw {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("That form could not be read. Reload the page and try again.");
  }
  return raw as Raw;
}

function text(raw: Raw, key: string): string {
  const v = raw[key];
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return "";
}

function flag(raw: Raw, key: string): boolean {
  return raw[key] === true;
}

/**
 * Full identifiers that must never be stored: SSNs, EINs, IBANs, card numbers
 * and long account or routing numbers. Text that is already masked ("...4471",
 * "XXXX4471") passes.
 */
const FULL_IDENTIFIER_PATTERNS: RegExp[] = [
  /\b\d{3}-\d{2}-\d{4}\b/, // SSN
  /\b\d{2}-\d{7}\b/, // EIN
  /\b(?:\d{4}[ -]){3}\d{4}\b/, // card number written in groups
  /\d{8,}/, // account, routing or card number
];
const IBAN = /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,4})?\b/g;

export function containsFullIdentifier(value: string): boolean {
  if (FULL_IDENTIFIER_PATTERNS.some((p) => p.test(value))) return true;
  // An IBAN is mostly digits. Requiring ten of them keeps ordinary capitalized text from matching.
  return (value.match(IBAN) ?? []).some((m) => m.replace(/\D/g, "").length >= 10);
}

/** Free text: trimmed, dash-free, length checked, and free of full identifiers. */
function clean(raw: Raw, key: string, label: string, max: number): string {
  const value = noEmDash(text(raw, key)).trim();
  if (value.length > max) throw new Error(`${label} is too long. Keep it under ${max} characters.`);
  if (containsFullIdentifier(value)) {
    throw new Error(`${label} looks like it contains a full account, card or tax ID number. Keep only the last 4 digits.`);
  }
  return value;
}

function required(raw: Raw, key: string, label: string, max = 120): string {
  const value = clean(raw, key, label, max);
  if (!value) throw new Error(`${label} is required.`);
  return value;
}

function optional(raw: Raw, key: string, label: string, max = 120): string | null {
  return clean(raw, key, label, max) || null;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function optionalEmail(raw: Raw, key: string, label: string): string | null {
  const value = text(raw, key);
  if (!value) return null;
  if (value.length > 254 || !EMAIL.test(value)) throw new Error(`${label} does not look like an email address.`);
  return value;
}

function oneOf<T extends string>(raw: Raw, key: string, label: string, allowed: Record<T, true>): T {
  const value = text(raw, key);
  if (!Object.hasOwn(allowed, value)) throw new Error(`Choose a valid ${label}.`);
  return value as T;
}

function wholeNumber(raw: Raw, key: string, label: string, min: number, max: number): number {
  const value = text(raw, key);
  const n = /^\d{1,6}$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${label} must be a whole number from ${min} to ${max}.`);
  }
  return n;
}

/** Dollars typed in a form, as integer cents. Blank is null. */
function dollars(raw: Raw, key: string, label: string): number | null {
  const value = text(raw, key);
  if (!value) return null;
  const cents = toCents(value);
  if (cents === null) throw new Error(`${label} must be a dollar amount, for example 25,000 or 500.00.`);
  if (cents <= 0) throw new Error(`${label} must be more than $0.00.`);
  if (cents > 100_000_000_00) throw new Error(`${label} is too large.`);
  return cents;
}

/** Exactly the last 4 digits of an EIN, or null when blank. Longer input is rejected, never truncated. */
export function parseEinLast4(value: string): string | null {
  const v = value.trim();
  if (!v) return null;
  if (!/^\d{4}$/.test(v)) {
    throw new Error("EIN: enter exactly the last 4 digits. Full EINs are never stored.");
  }
  return v;
}

/** Exactly the last 4 characters of an account number. Longer input is rejected, never truncated. */
export function parseAccountMask(value: string): string {
  const v = value.trim();
  if (!/^[0-9A-Za-z]{4}$/.test(v)) {
    throw new Error("Account number: enter exactly the last 4 characters. Full account numbers are never stored.");
  }
  return v;
}

function isTimezone(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- change tracking

interface Change {
  field: string;
  label: string;
  from: unknown;
  to: unknown;
}

type Shown = (value: unknown) => string;

const plain: Shown = (v) => (v === null || v === undefined || v === "" ? "blank" : String(v));
const onOff: Shown = (v) => (v ? "on" : "off");
const money: Shown = (v) => (typeof v === "number" ? formatUsd(v) : "off");
/** Long text is summarized, not repeated, in the audit summary. */
const edited: Shown = () => "";

interface FieldSpec<T> {
  key: keyof T & string;
  label: string;
  show?: Shown;
}

function diff<T extends object>(before: T, after: Partial<T>, specs: FieldSpec<T>[], prefix = ""): Change[] {
  const changes: Change[] = [];
  for (const spec of specs) {
    if (!(spec.key in after)) continue;
    const from = before[spec.key] ?? null;
    const to = after[spec.key] ?? null;
    if (from !== to) changes.push({ field: `${prefix}${spec.key}`, label: spec.label, from, to });
  }
  return changes;
}

function describe(changes: Change[], shows: Map<string, Shown>): string {
  return changes
    .map((c) => {
      const show = shows.get(c.field) ?? plain;
      if (show === edited) return `${c.label} edited`;
      return `${c.label} ${show(c.from)} to ${show(c.to)}`;
    })
    .join("; ");
}

function showMap<T>(specs: FieldSpec<T>[], prefix = ""): Map<string, Shown> {
  return new Map(specs.map((s) => [`${prefix}${s.key}`, s.show ?? plain]));
}

const CLIENT_FIELDS: FieldSpec<Client>[] = [
  { key: "name", label: "Name" },
  { key: "code", label: "Code" },
  { key: "kind", label: "Kind" },
  { key: "music_modules_enabled", label: "Music and touring modules", show: onOff },
  { key: "primary_contact_name", label: "Primary contact" },
  { key: "primary_contact_email", label: "Primary contact email" },
  { key: "manager_name", label: "Manager" },
  { key: "manager_email", label: "Manager email" },
  { key: "bookkeeper_name", label: "Bookkeeper" },
  { key: "bookkeeper_email", label: "Bookkeeper email" },
  { key: "notes", label: "Notes", show: edited },
];

const ENTITY_FIELDS: FieldSpec<Entity>[] = [
  { key: "name", label: "Name" },
  { key: "short_name", label: "Short name" },
  { key: "entity_type", label: "Type" },
  { key: "qbo_company_name", label: "QBO company" },
  { key: "qbo_subscription", label: "Subscription" },
  { key: "accounting_basis", label: "Basis" },
  { key: "ein_last4", label: "EIN last 4" },
  { key: "is_excluded", label: "Excluded / Non-LLC", show: onOff },
  { key: "exclusion_reason", label: "Exclusion reason", show: edited },
  { key: "recon_due_days", label: "Recon due days" },
  { key: "package_due_day", label: "Package due day" },
];

const POSTING_FIELDS: FieldSpec<PostingRules>[] = [
  { key: "blank_vendor_on_feed", label: "Blank Vendor/Payee on feed lines", show: onOff },
  { key: "structured_memo", label: "Structured memo", show: onOff },
  { key: "stop_threshold_cents", label: "Stop threshold", show: money },
  { key: "auto_lane_under_cents", label: "Auto lane under", show: money },
  { key: "personal_card_by_merchant", label: "Personal card by merchant", show: onOff },
  { key: "batch_size", label: "Batch size" },
  { key: "notes", label: "Posting notes", show: edited },
];

const ACCOUNT_FIELDS: FieldSpec<Account>[] = [
  { key: "name", label: "Name" },
  { key: "institution", label: "Institution" },
  { key: "account_type", label: "Type" },
  { key: "currency", label: "Currency" },
  { key: "account_mask", label: "Last 4" },
  { key: "qbo_account_name", label: "QBO account" },
  { key: "statement_close_day", label: "Statement close day" },
  { key: "is_excluded", label: "Excluded / Non-LLC", show: onOff },
  { key: "exclusion_reason", label: "Exclusion reason", show: edited },
  { key: "feed_status", label: "Feed status" },
  { key: "feed_error_code", label: "Feed error code" },
  { key: "is_active", label: "Active", show: onOff },
];

const SETTINGS_FIELDS: FieldSpec<AppSettings>[] = [
  { key: "practice_name", label: "Practice name" },
  { key: "timezone", label: "Timezone" },
  { key: "unanswered_days", label: "Unanswered days" },
  { key: "digest_frequency", label: "Digest" },
  { key: "digest_email", label: "Digest email" },
  { key: "default_batch_size", label: "Default batch size" },
  { key: "date_window_days", label: "Tie-out date window days" },
];

/** Only the fields that changed, so an update never rewrites a column it did not touch. */
function patchOf<T>(changes: Change[], after: Partial<T>): Partial<T> {
  const patch: Partial<T> = {};
  for (const c of changes) {
    const key = c.field as keyof T;
    if (key in (after as object)) patch[key] = after[key];
  }
  return patch;
}

// ---------------------------------------------------------------- clients

function parseClient(raw: unknown) {
  const r = asRecord(raw);
  const code = text(r, "code").toUpperCase();
  if (!/^[A-Z0-9]{2,6}$/.test(code)) throw new Error("Code must be 2 to 6 letters or digits, for example MV.");
  return {
    name: required(r, "name", "Client name"),
    code,
    kind: oneOf(r, "kind", "client kind", CLIENT_KINDS),
    music_modules_enabled: flag(r, "music_modules_enabled"),
    primary_contact_name: optional(r, "primary_contact_name", "Primary contact name"),
    primary_contact_email: optionalEmail(r, "primary_contact_email", "Primary contact email"),
    manager_name: optional(r, "manager_name", "Manager name"),
    manager_email: optionalEmail(r, "manager_email", "Manager email"),
    bookkeeper_name: optional(r, "bookkeeper_name", "Bookkeeper name"),
    bookkeeper_email: optionalEmail(r, "bookkeeper_email", "Bookkeeper email"),
    notes: optional(r, "notes", "Notes", 2000),
  } satisfies Partial<Client>;
}

async function assertCodeFree(store: Store, code: string, exceptId: ID | null): Promise<void> {
  const clients = await store.list("clients");
  const taken = clients.find((c) => c.id !== exceptId && c.code.toUpperCase() === code);
  if (taken) throw new Error(`Code ${code} is already used by ${taken.name}. Pick another short code.`);
}

export async function createClient(store: Store, user: SessionUser, raw: unknown): Promise<{ client: Client; message: string }> {
  const input = parseClient(raw);
  await assertCodeFree(store, input.code, null);
  const [client] = await store.insert("clients", [input]);
  await audit(store, user, {
    action: "client.create",
    subject_type: "client",
    subject_id: client.id,
    client_id: client.id,
    summary: `Added client ${client.name} (${client.code}).`,
    detail: { kind: client.kind, music_modules_enabled: client.music_modules_enabled },
  });
  return { client, message: `${client.name} added. Add its first entity next.` };
}

export async function updateClient(
  store: Store,
  user: SessionUser,
  clientId: ID,
  raw: unknown,
): Promise<{ client: Client; message: string }> {
  const before = await store.get("clients", clientId);
  if (!before) throw new Error("That client could not be found.");
  const input = parseClient(raw);
  const changes = diff(before, input, CLIENT_FIELDS);
  if (changes.length === 0) return { client: before, message: "No changes to save." };
  if (input.code !== before.code) await assertCodeFree(store, input.code, clientId);

  const client = await store.update("clients", clientId, patchOf<Client>(changes, input));
  await audit(store, user, {
    action: "client.update",
    subject_type: "client",
    subject_id: client.id,
    client_id: client.id,
    summary: `Updated client ${client.name}: ${describe(changes, showMap(CLIENT_FIELDS))}.`,
    detail: { changes: changes.map(({ field, from, to }) => ({ field, from, to })) },
  });
  return { client, message: `${client.name} saved.` };
}

/** Archive hides a client from closes, the calendar and the switcher. Nothing is deleted, and it can be restored. */
export async function setClientArchived(
  store: Store,
  user: SessionUser,
  clientId: ID,
  archived: boolean,
): Promise<{ client: Client; message: string }> {
  const before = await store.get("clients", clientId);
  if (!before) throw new Error("That client could not be found.");
  if (before.is_archived === archived) {
    return { client: before, message: archived ? `${before.name} is already archived.` : `${before.name} is already active.` };
  }
  const client = await store.update("clients", clientId, { is_archived: archived });
  await audit(store, user, {
    action: archived ? "client.archive" : "client.restore",
    subject_type: "client",
    subject_id: client.id,
    client_id: client.id,
    summary: archived
      ? `Archived client ${client.name}. Its records are kept and it no longer appears in closes.`
      : `Restored client ${client.name} from the archive.`,
  });
  return { client, message: archived ? `${client.name} archived. Nothing was deleted.` : `${client.name} restored.` };
}

// ---------------------------------------------------------------- entities

function parseEntity(raw: unknown, existing: PostingRules | null) {
  const r = asRecord(raw);
  const isExcluded = flag(r, "is_excluded");
  const reason = optional(r, "exclusion_reason", "Exclusion reason", 300);
  if (isExcluded && !reason) {
    throw new Error("Say why this entity is excluded, for example a separate foundation with its own books.");
  }

  const stop = dollars(r, "stop_threshold", "Stop threshold");
  if (stop === null) throw new Error("Stop threshold is required. The usual value is $25,000.");
  const autoLane = dollars(r, "auto_lane_under", "Auto lane amount");
  if (autoLane !== null && autoLane >= stop) {
    throw new Error("The auto lane amount must be lower than the stop threshold.");
  }

  const posting_rules: PostingRules = {
    ...DEFAULT_POSTING_RULES,
    ...(existing ?? {}),
    blank_vendor_on_feed: flag(r, "blank_vendor_on_feed"),
    structured_memo: flag(r, "structured_memo"),
    stop_threshold_cents: stop,
    auto_lane_under_cents: autoLane,
    personal_card_by_merchant: flag(r, "personal_card_by_merchant"),
    batch_size: wholeNumber(r, "batch_size", "Batch size", BATCH_SIZE_MIN, BATCH_SIZE_MAX),
    notes: clean(r, "posting_notes", "Posting notes", 2000),
  };

  return {
    name: required(r, "name", "Entity name"),
    short_name: required(r, "short_name", "Short name", 24),
    entity_type: oneOf(r, "entity_type", "entity type", ENTITY_TYPES),
    qbo_company_name: optional(r, "qbo_company_name", "QBO company name"),
    qbo_subscription: oneOf(r, "qbo_subscription", "QBO subscription", SUBSCRIPTIONS),
    accounting_basis: oneOf(r, "accounting_basis", "accounting basis", BASES),
    ein_last4: parseEinLast4(text(r, "ein_last4")),
    is_excluded: isExcluded,
    exclusion_reason: isExcluded ? reason : null,
    recon_due_days: wholeNumber(r, "recon_due_days", "Recon due days", 1, 60),
    package_due_day: wholeNumber(r, "package_due_day", "Package due day", 1, 28),
    posting_rules,
  } satisfies Partial<Entity>;
}

export async function createEntity(
  store: Store,
  user: SessionUser,
  clientId: ID,
  raw: unknown,
): Promise<{ entity: Entity; message: string }> {
  const client = await store.get("clients", clientId);
  if (!client) throw new Error("That client could not be found.");
  if (client.is_archived) throw new Error("Restore this client before adding an entity.");
  const input = parseEntity(raw, null);
  const [entity] = await store.insert("entities", [{ client_id: clientId, ...input }]);
  await audit(store, user, {
    action: "entity.create",
    subject_type: "entity",
    subject_id: entity.id,
    client_id: clientId,
    entity_id: entity.id,
    summary: `Added entity ${entity.name} to ${client.name}${entity.is_excluded ? " as Excluded / Non-LLC" : ""}.`,
    detail: { entity_type: entity.entity_type, is_excluded: entity.is_excluded, posting_rules: entity.posting_rules },
  });
  // No accounts yet, so there are no close facts to refresh. The first account does that.
  return { entity, message: `${entity.name} added. Add its accounts next.` };
}

export async function updateEntity(
  store: Store,
  user: SessionUser,
  entityId: ID,
  raw: unknown,
  period: Period,
): Promise<{ entity: Entity; message: string }> {
  const before = await store.get("entities", entityId);
  if (!before) throw new Error("That entity could not be found.");
  const input = parseEntity(raw, before.posting_rules);

  const changes = diff(before, input, ENTITY_FIELDS);
  const ruleChanges = diff({ ...DEFAULT_POSTING_RULES, ...before.posting_rules }, input.posting_rules, POSTING_FIELDS, "posting_rules.");
  const all = [...changes, ...ruleChanges];
  if (all.length === 0) return { entity: before, message: "No changes to save." };

  const patch = patchOf<Entity>(changes, input);
  if (ruleChanges.length > 0) patch.posting_rules = input.posting_rules;
  const entity = await store.update("entities", entityId, patch);

  const shows = new Map([...showMap(ENTITY_FIELDS), ...showMap(POSTING_FIELDS, "posting_rules.")]);
  await audit(store, user, {
    action: "entity.update",
    subject_type: "entity",
    subject_id: entity.id,
    client_id: entity.client_id,
    entity_id: entity.id,
    summary: `Updated entity ${entity.name}: ${describe(all, shows)}.`,
    detail: { changes: all.map(({ field, from, to }) => ({ field, from, to })) },
  });

  const touched = new Set(all.map((c) => c.field));
  if (touched.has("recon_due_days")) await resyncReconDueDates(store, entity, period);
  if (touched.has("package_due_day")) await resyncPackageDueDates(store, entity, period);
  if (touched.has("is_excluded")) await refreshCloseStatus(store, entity.id, period);
  return { entity, message: `${entity.name} saved.` };
}

// ---------------------------------------------------------------- accounts

function parseAccount(raw: unknown) {
  const r = asRecord(raw);
  const isExcluded = flag(r, "is_excluded");
  const reason = optional(r, "exclusion_reason", "Exclusion reason", 300);
  if (isExcluded && !reason) {
    throw new Error("Say why this account is excluded, for example a blocked trust held by a trustee.");
  }
  const currency = text(r, "currency").toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error("Currency must be a three letter code such as USD.");

  const feedStatus = oneOf(r, "feed_status", "feed status", FEED_STATUSES);
  let feedCode: string | null = null;
  if (feedStatus === "error" || feedStatus === "disconnected") {
    const code = text(r, "feed_error_code").replace(/^error\s*/i, "");
    if (code && !/^[0-9A-Za-z][0-9A-Za-z ._-]{0,19}$/.test(code)) {
      throw new Error("Feed error code should be the short code QBO shows, for example 377.");
    }
    feedCode = code || null;
  }

  return {
    name: required(r, "name", "Account name"),
    institution: clean(r, "institution", "Institution", 120),
    account_type: oneOf(r, "account_type", "account type", ACCOUNT_TYPES),
    currency,
    account_mask: parseAccountMask(text(r, "account_mask")),
    qbo_account_name: optional(r, "qbo_account_name", "QBO account name"),
    statement_close_day: wholeNumber(r, "statement_close_day", "Statement close day", 1, 31),
    is_excluded: isExcluded,
    exclusion_reason: isExcluded ? reason : null,
    feed_status: feedStatus,
    feed_error_code: feedCode,
    is_active: flag(r, "is_active"),
  } satisfies Partial<Account>;
}

export async function createAccount(
  store: Store,
  user: SessionUser,
  entityId: ID,
  raw: unknown,
  period: Period,
): Promise<{ account: Account; message: string }> {
  const entity = await store.get("entities", entityId);
  if (!entity) throw new Error("That entity could not be found.");
  const input = parseAccount(raw);
  const [account] = await store.insert("accounts", [{ entity_id: entityId, ...input }]);
  await audit(store, user, {
    action: "account.create",
    subject_type: "account",
    subject_id: account.id,
    client_id: entity.client_id,
    entity_id: entityId,
    summary: `Added account ${account.name} ...${account.account_mask} to ${entity.name}${account.is_excluded ? " as Excluded / Non-LLC" : ""}.`,
    detail: {
      account_type: account.account_type,
      statement_close_day: account.statement_close_day,
      is_excluded: account.is_excluded,
    },
  });
  // A new included account starts the month at Not Started, which can move the entity's rollup.
  // An excluded entity has no close to refresh.
  if (!entity.is_excluded) await refreshCloseStatus(store, entityId, period);
  return { account, message: `${account.name} ...${account.account_mask} added.` };
}

export async function updateAccount(
  store: Store,
  user: SessionUser,
  accountId: ID,
  raw: unknown,
  period: Period,
): Promise<{ account: Account; message: string }> {
  const before = await store.get("accounts", accountId);
  if (!before) throw new Error("That account could not be found.");
  const entity = await store.get("entities", before.entity_id);
  if (!entity) throw new Error("That account's entity could not be found.");
  const input = parseAccount(raw);

  const changes = diff(before, input, ACCOUNT_FIELDS);
  if (changes.length === 0) return { account: before, message: "No changes to save." };
  const account = await store.update("accounts", accountId, patchOf<Account>(changes, input));

  await audit(store, user, {
    action: "account.update",
    subject_type: "account",
    subject_id: account.id,
    client_id: entity.client_id,
    entity_id: entity.id,
    summary: `Updated account ${account.name} ...${account.account_mask}: ${describe(changes, showMap(ACCOUNT_FIELDS))}.`,
    detail: { changes: changes.map(({ field, from, to }) => ({ field, from, to })) },
  });

  const touched = new Set(changes.map((c) => c.field));
  // An excluded entity is never part of a close, so there is nothing to refresh for it.
  if (!entity.is_excluded) {
    if (touched.has("statement_close_day")) await resyncReconDueDates(store, entity, period, account.id);
    if (touched.has("is_excluded") || touched.has("is_active") || touched.has("statement_close_day")) {
      await refreshCloseStatus(store, entity.id, period);
    }
  }
  return { account, message: `${account.name} ...${account.account_mask} saved.` };
}

// ---------------------------------------------------------------- deadlines follow the registry

/**
 * Recon deadlines are stored on each account month. When the statement close
 * day or the entity's recon target changes, months from the one in scope
 * onward that are not yet verified pick up the new date. Verified months and
 * earlier months keep the deadline they were worked against.
 */
async function resyncReconDueDates(store: Store, entity: Entity, fromPeriod: Period, onlyAccountId?: ID): Promise<void> {
  const [accounts, aps] = await Promise.all([
    store.list("accounts", { where: { entity_id: entity.id } }),
    store.list("account_periods", { where: { entity_id: entity.id } }),
  ]);
  const byId = new Map(accounts.map((a) => [a.id, a]));
  for (const ap of aps) {
    if (ap.period < fromPeriod || ap.recon_status === "verified") continue;
    if (onlyAccountId && ap.account_id !== onlyAccountId) continue;
    const account = byId.get(ap.account_id);
    if (!account) continue;
    const due = reconDueOn(ap.period, account, entity);
    if (due !== ap.recon_due_on) await store.update("account_periods", ap.id, { recon_due_on: due });
  }
}

/** Same idea for the package deadline: unsent months from the one in scope onward follow the new day. */
async function resyncPackageDueDates(store: Store, entity: Entity, fromPeriod: Period): Promise<void> {
  const cps = await store.list("close_periods", { where: { entity_id: entity.id } });
  for (const cp of cps) {
    if (cp.period < fromPeriod || cp.package_sent_at) continue;
    const due = packageDueOn(cp.period, entity);
    if (due !== cp.package_due_on) await store.update("close_periods", cp.id, { package_due_on: due });
  }
}

// ---------------------------------------------------------------- practice settings

function parseSettings(raw: unknown) {
  const r = asRecord(raw);
  const timezone = text(r, "timezone");
  if (!isTimezone(timezone)) throw new Error("Choose a valid timezone.");
  const frequency = oneOf(r, "digest_frequency", "digest frequency", DIGEST_FREQUENCIES);
  const digestEmail = optionalEmail(r, "digest_email", "Digest email");
  if (frequency !== "off" && !digestEmail) {
    throw new Error("Add the email address the digest should go to, or turn the digest off.");
  }
  return {
    practice_name: required(r, "practice_name", "Practice name"),
    timezone,
    unanswered_days: wholeNumber(r, "unanswered_days", "Unanswered days", 1, 90),
    digest_frequency: frequency,
    digest_email: digestEmail,
    default_batch_size: wholeNumber(r, "default_batch_size", "Default batch size", BATCH_SIZE_MIN, BATCH_SIZE_MAX),
    date_window_days: wholeNumber(r, "date_window_days", "Tie-out date window", 0, 10),
  } satisfies Partial<AppSettings>;
}

/**
 * The practice settings. A new database has no settings row yet: the first page the principal
 * opens creates it. The database lets only the principal write settings, so until then anyone
 * else reads the same defaults, which are not stored.
 */
export async function loadPracticeSettings(store: Store): Promise<AppSettings> {
  const rows = await store.list("app_settings", { limit: 1 });
  if (rows[0]) return rows[0];
  try {
    const [created] = await store.insert("app_settings", [{}]);
    return created;
  } catch {
    // Refused because this user is not the principal, or another request created the row a moment ago.
    const [existing] = await store.list("app_settings", { limit: 1 });
    return existing ?? withDefaults("app_settings", {});
  }
}

export async function updateSettings(
  store: Store,
  user: SessionUser,
  raw: unknown,
): Promise<{ settings: AppSettings; message: string }> {
  if (user.role !== "principal") throw new Error("Only the principal can change practice settings.");
  const input = parseSettings(raw);
  const rows = await store.list("app_settings", { limit: 1 });
  const before = rows[0] ?? (await store.insert("app_settings", [{}]))[0];

  const changes = diff(before, input, SETTINGS_FIELDS);
  if (changes.length === 0) return { settings: before, message: "No changes to save." };
  const settings = await store.update("app_settings", before.id, {
    ...patchOf<AppSettings>(changes, input),
    updated_at: new Date().toISOString(),
  });
  await audit(store, user, {
    action: "settings.update",
    subject_type: "app_settings",
    subject_id: settings.id,
    summary: `Updated practice settings: ${describe(changes, showMap(SETTINGS_FIELDS))}.`,
    detail: { changes: changes.map(({ field, from, to }) => ({ field, from, to })) },
  });
  return { settings, message: "Settings saved." };
}
