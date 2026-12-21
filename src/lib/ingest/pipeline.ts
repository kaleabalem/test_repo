import "server-only";

import { createHash } from "node:crypto";

import { audit } from "@/lib/audit";
import type { SessionUser } from "@/lib/auth";
import type { NewRow, Store } from "@/lib/db";
import {
  DOC_TYPES,
  type Account,
  type AccountPeriod,
  type Client,
  type DocType,
  type DocumentRow,
  type Entity,
  type ID,
  type ISODate,
  type Job,
  type ParseStatus,
  type ParseSummary,
  type Period,
  type QboTransaction,
  type StatementLine,
} from "@/lib/db/types";
import { addDays, addMonths, formatDate, formatUsd, maskAccount, periodLabel, periodOf, plural, statementCloseDate } from "@/lib/format";
import { llmAvailable, LlmError, toLlmError } from "@/lib/llm/client";
import { extractDocumentFacts, extractStatementMeta, extractStatementPages, type ExtractedLine, type StatementMeta } from "@/lib/llm/extract";
import { ensureAccountPeriod, refreshCloseStatus } from "@/lib/services/close";
import { checkDrift } from "@/lib/services/drift";

import { decodeText, ParseError, type ParseIssue } from "./csv";
import { statedAccountMasks } from "./detect";
import {
  acceptedKinds,
  DOC_TYPE_LABEL,
  fileKind,
  isRegisterType,
  isReportType,
  isStatementType,
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_LABEL,
  mimeFor,
  needsAccount,
  needsPeriod,
  safeFileName,
  type FileKind,
} from "./doc-types";
import { IngestError } from "./errors";
import { footCheck } from "./foot";
import {
  parseQboAccountList,
  parseQboRegister,
  parseQboReport,
  registerBalanceAsOf,
  type ParsedAccountList,
  type ParsedQboRow,
  type ParsedRegister,
  type ParsedReport,
} from "./qbo-csv";
import { parseStatementCsv, type CardAmounts } from "./statement-csv";

/**
 * Document Vault ingestion.
 *
 * Order of work for every upload:
 *   1. validate the form (entity belongs to the client, account to the entity)
 *   2. SHA-256 the bytes and refuse a file this entity already has
 *   3. read the file and run every check that can refuse it (nothing is written yet)
 *   4. store the bytes in private storage and insert the document row
 *   5. write the parsed rows, update the account period, refresh the close status
 *
 * Step 3 before step 4 means a file that cannot be used never lands in the vault,
 * so it never blocks a corrected upload through the duplicate rule.
 *
 * Every row written carries the entity of the document. Source rows are never
 * deleted: the only rows removed are derived ones (statement lines, QBO rows,
 * report lines, matches) that a newer file for the same account and month replaces.
 * File contents are never logged.
 */

export interface UploadInput {
  clientId: ID;
  entityId: ID;
  accountId: ID | null;
  period: Period | null;
  docType: DocType;
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
  /** The CPA confirmed that this statement replaces the one on file for the account and month. */
  replace?: boolean;
  /** QBO register exports: the date through which QBO's register is complete. Defaults to the latest date in the export. */
  feedCutoffDate?: ISODate | null;
  /** Card statement CSVs with one Amount column: how the file lists purchases. */
  cardAmounts?: CardAmounts;
  /** Account List: mark accounts that are on file but missing from the list as inactive. */
  markMissingInactive?: boolean;
  /** Largest accepted file in bytes. Defaults to the through-the-app limit; the route raises it for files sent straight to storage. */
  maxBytes?: number;
}

export type IngestOutcome = "parsed" | "needs_review" | "queued" | "pending" | "stored";

/** A job without its cursor: the cursor carries staged statement lines and is never sent to the browser. */
export type PublicJob = Pick<Job, "id" | "kind" | "status" | "total" | "done" | "attempts" | "error" | "document_id" | "account_id" | "period" | "updated_at">;

export function publicJob(job: Job): PublicJob {
  const { id, kind, status, total, done, attempts, error, document_id, account_id, period, updated_at } = job;
  return { id, kind, status, total, done, attempts, error, document_id, account_id, period, updated_at };
}

export interface IngestResult {
  document: DocumentRow;
  job: PublicJob | null;
  outcome: IngestOutcome;
  /** One line for the uploader. */
  message: string;
  /** Things to check, most important first. */
  notes: string[];
  /** True when the statement was stored unread and its balances can be keyed by hand. */
  balancesByHand?: boolean;
}

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_ATTEMPTS = 3;
/** Transaction pages per Claude call. */
const PAGES_PER_WINDOW = 3;

const nowIso = () => new Date().toISOString();
const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function chunks<T>(items: T[], size = 100): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

const accountLabel = (entity: Entity, account: Account) => `${entity.short_name} ${account.name} ${maskAccount(account.account_mask)}`;

/** A type's label as it reads mid-sentence: "bank statement", "QBO Transaction Detail by Account". */
const typeText = (docType: DocType) => (DOC_TYPE_LABEL[docType].startsWith("QBO") ? DOC_TYPE_LABEL[docType] : DOC_TYPE_LABEL[docType].toLowerCase());

/** The statement window for an account and month: the day after the prior close through this close. */
export function statementWindow(account: Pick<Account, "statement_close_day">, period: Period): { start: ISODate; end: ISODate } {
  return {
    start: addDays(statementCloseDate(addMonths(period, -1), account.statement_close_day), 1),
    end: statementCloseDate(period, account.statement_close_day),
  };
}

/** Review notes go to the document's parse summary. Plain notes stay in the audit detail. */
const reviewNotes = (issues: ParseIssue[]) => issues.filter((i) => i.severity === "review").map(({ line_no, note }) => ({ line_no, note }));
const plainNotes = (issues: ParseIssue[]) => issues.filter((i) => i.severity === "note").map((i) => i.note);

// ================================================================ context

interface Context {
  client: Client;
  entity: Entity;
  account: Account | null;
  period: Period | null;
  docType: DocType;
  kind: FileKind;
  mime: string;
  fileName: string;
}

async function resolveContext(store: Store, input: UploadInput): Promise<Context> {
  const fileName = (input.fileName || "").trim();
  if (!fileName) throw new IngestError("The upload has no file name.", "invalid");
  if (input.bytes.byteLength === 0) throw new IngestError(`"${fileName}" is empty.`, "invalid");
  const maxBytes = input.maxBytes ?? MAX_UPLOAD_BYTES;
  if (input.bytes.byteLength > maxBytes) {
    const label = input.maxBytes ? `${Math.floor(maxBytes / (1024 * 1024))} MB` : MAX_UPLOAD_LABEL;
    throw new IngestError(`"${fileName}" is larger than ${label}. Split the file or export a shorter date range.`, "too_large");
  }
  if (!(DOC_TYPES as readonly string[]).includes(input.docType)) throw new IngestError("Pick a document type.", "invalid");

  const [client, entity] = await Promise.all([store.get("clients", input.clientId), store.get("entities", input.entityId)]);
  if (!client) throw new IngestError("That client could not be found.", "invalid");
  if (!entity || entity.client_id !== client.id) {
    throw new IngestError("That entity does not belong to the selected client. Entities are never mixed: pick the entity again.", "invalid");
  }
  let account: Account | null = null;
  if (input.accountId) {
    account = await store.get("accounts", input.accountId);
    if (!account || account.entity_id !== entity.id) {
      throw new IngestError(`That account does not belong to ${entity.name}. Pick the account again.`, "invalid");
    }
  }

  let docType = input.docType;
  if (needsAccount(docType) && !account) {
    throw new IngestError(`Pick the account this ${typeText(docType)} belongs to.`, "invalid");
  }
  // A statement's type follows the account it is for.
  if (isStatementType(docType) && account) docType = account.account_type === "credit_card" ? "card_statement" : "bank_statement";

  const period = input.period && PERIOD_RE.test(input.period) ? input.period : null;
  if (input.period && !period) throw new IngestError("The month must be written as YYYY-MM.", "invalid");
  if (needsPeriod(docType) && !period) throw new IngestError(`Pick the month this ${typeText(docType)} is for.`, "invalid");
  if (input.feedCutoffDate && !DATE_RE.test(input.feedCutoffDate)) throw new IngestError("The feed cutoff date must be a date.", "invalid");

  const mime = mimeFor(fileName, input.mimeType);
  const kind = fileKind(fileName, mime);
  if (!acceptedKinds(docType).includes(kind)) {
    throw new IngestError(
      isStatementType(docType)
        ? `"${fileName}" is not a CSV or PDF. Upload the bank's CSV download or the PDF statement.`
        : `"${fileName}" is not a CSV. In QBO, open the report, choose Export and then Export to CSV.`,
      "unreadable",
    );
  }
  if (kind === "pdf" && !(input.bytes[0] === 0x25 && input.bytes[1] === 0x50 && input.bytes[2] === 0x44 && input.bytes[3] === 0x46)) {
    throw new IngestError(`"${fileName}" is named as a PDF but is not one.`, "unreadable");
  }
  return { client, entity, account, period, docType, kind, mime, fileName };
}

function readText(ctx: Context, bytes: Uint8Array): string {
  const text = decodeText(bytes);
  if (text.includes("\u0000")) {
    throw new IngestError(`"${ctx.fileName}" is not a text file. Export it as CSV and upload that.`, "unreadable");
  }
  return text;
}

/**
 * A statement whose title rows name a different account is refused. Reading it
 * would put one account's lines in another account's books, possibly another
 * entity's. A file that names no account is accepted as chosen.
 */
function refuseOtherAccount(fileName: string, text: string, entity: Entity, account: Account): void {
  const named = statedAccountMasks(text);
  const mask = account.account_mask.replace(/\D/g, "").slice(-4);
  if (named.length === 0 || !mask || named.includes(mask)) return;
  throw new IngestError(
    `"${fileName}" names an account ending ${named.join(" and ")}, but it was uploaded to ${accountLabel(entity, account)}. Pick the right account and upload again. Nothing was stored.`,
    "invalid",
    { named_masks: named, account_mask: mask },
  );
}

function parseOrRefuse<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof ParseError) throw new IngestError(`${err.message} Nothing was stored.`, "unreadable");
    throw err;
  }
}

// ================================================================ statements

interface IncomingLine {
  posted_date: ISODate;
  amount_cents: number;
  description: string;
  running_balance_cents: number | null;
  check_number: string | null;
  ocr_flag: boolean;
  ocr_note: string | null;
}

interface StatementPlan {
  account: Account;
  entity: Entity;
  period: Period;
  opening: number | null;
  ending: number | null;
  start: ISODate;
  end: ISODate;
  keep: { existing: StatementLine; line_no: number; incoming: IncomingLine }[];
  remove: StatementLine[];
  add: { line_no: number; incoming: IncomingLine }[];
  earlier: DocumentRow | null;
  hadStatement: boolean;
}

const lineKey = (l: Pick<IncomingLine, "posted_date" | "amount_cents" | "description">) =>
  `${l.posted_date}|${l.amount_cents}|${l.description.toLowerCase().replace(/\s+/g, " ").trim()}`;

/** Refuse a statement that is not for the chosen month, and note lines outside its window. */
function checkStatementDates(
  ctx: { account: Account; entity: Entity; period: Period },
  dates: ISODate[],
  statedStart: ISODate | null,
  statedEnd: ISODate | null,
  refusal = "Nothing was stored.",
): { start: ISODate; end: ISODate; issues: ParseIssue[] } {
  const window = statementWindow(ctx.account, ctx.period);
  const label = `${accountLabel(ctx.entity, ctx.account)}, ${periodLabel(ctx.period)}`;
  const issues: ParseIssue[] = [];
  // A statement cycle can end a few days into the next month, so the stated end gets a week of grace.
  if (statedEnd && periodOf(statedEnd) !== ctx.period && !(statedEnd >= window.start && statedEnd <= addDays(window.end, 7))) {
    throw new IngestError(
      `This statement ends ${formatDate(statedEnd, { year: true })}, which is not in the statement month chosen (${label}). Change the month and upload again. ${refusal}`,
      "invalid",
    );
  }
  const start = statedStart && statedStart <= (statedEnd ?? window.end) ? statedStart : window.start;
  const end = statedEnd ?? window.end;
  if (dates.length > 0) {
    const inside = dates.filter((d) => d >= start && d <= end).length;
    const sorted = [...dates].sort();
    if (inside === 0) {
      throw new IngestError(
        `None of the ${plural(dates.length, "line")} (dated ${formatDate(sorted[0], { year: true })} to ${formatDate(sorted[sorted.length - 1], { year: true })}) fall in the statement window for ${label}: ${formatDate(start, { year: true })} to ${formatDate(end, { year: true })}. Change the month and upload again. ${refusal}`,
        "invalid",
      );
    }
    if (inside < dates.length) {
      issues.push({
        line_no: null,
        severity: "review",
        note: `${dates.length - inside} of ${plural(dates.length, "line")} ${dates.length - inside === 1 ? "is" : "are"} dated outside the statement window (${formatDate(start, { year: true })} to ${formatDate(end, { year: true })}). Check that the file covers one statement and that the account's statement close day is right.`,
      });
    }
  }
  return { start, end, issues };
}

/**
 * What is on file for the account and month. Refuses a verified month, and a
 * month that already has a statement unless the CPA confirmed the re-upload.
 */
async function statementSlot(
  store: Store,
  ctx: { account: Account; entity: Entity; period: Period },
  replace: boolean,
  refusal: string,
): Promise<{ existing: StatementLine[]; earlier: DocumentRow | null; hadStatement: boolean }> {
  const { account, entity, period } = ctx;
  const label = `${accountLabel(entity, account)}, ${periodLabel(period)}`;
  const ap = await store.find("account_periods", { account_id: account.id, period });
  const existing = await store.list("statement_lines", { where: { account_id: account.id, period }, orderBy: "line_no" });
  const earlier = ap?.statement_document_id ? await store.get("documents", ap.statement_document_id) : null;
  const hadStatement = Boolean(ap?.statement_document_id) || existing.length > 0;

  if (ap?.recon_status === "verified") {
    throw new IngestError(`${label} is reconciled and verified. A statement cannot be added to or replaced on a verified month. ${refusal}`, "locked");
  }
  if (hadStatement && !replace) {
    const which = earlier ? `: "${earlier.file_name}", uploaded ${formatDate(earlier.uploaded_at.slice(0, 10), { year: true })} by ${earlier.uploaded_by}` : "";
    throw new IngestError(
      `A statement already exists for ${label}${which}. ${refusal} To replace it, confirm the re-upload.`,
      "statement_exists",
      { account_id: account.id, period, earlier_document_id: earlier?.id ?? null, earlier_file_name: earlier?.file_name ?? null, line_count: existing.length },
    );
  }
  return { existing, earlier, hadStatement };
}

/** Everything that can refuse a statement, and the line by line change it would make. Writes nothing. */
async function planStatement(
  store: Store,
  ctx: { account: Account; entity: Entity; period: Period },
  incoming: IncomingLine[],
  balances: { opening: number | null; ending: number | null; start: ISODate; end: ISODate },
  replace: boolean,
  refusal = "Nothing was stored.",
): Promise<StatementPlan> {
  const { account, entity, period } = ctx;
  const label = `${accountLabel(entity, account)}, ${periodLabel(period)}`;
  const { existing, earlier, hadStatement } = await statementSlot(store, ctx, replace, refusal);

  // Lines that are the same in both files keep their row, so holds and matches stay attached.
  const pool = new Map<string, StatementLine[]>();
  for (const l of existing) pool.set(lineKey(l), [...(pool.get(lineKey(l)) ?? []), l]);
  const keep: StatementPlan["keep"] = [];
  const add: StatementPlan["add"] = [];
  incoming.forEach((line, i) => {
    const hit = pool.get(lineKey(line))?.shift();
    if (hit) keep.push({ existing: hit, line_no: i + 1, incoming: line });
    else add.push({ line_no: i + 1, incoming: line });
  });
  const remove = [...pool.values()].flat();

  if (remove.length > 0) {
    let decided = 0;
    for (const ids of chunks(remove.map((l) => l.id))) {
      const [holds, items, settlements, pairsFrom, pairsTo] = await Promise.all([
        store.list("hold_items", { where: { statement_line_id: ids } }),
        store.list("qbo_action_items", { where: { statement_line_id: ids } }),
        store.list("show_settlements", { where: { matched_statement_line_id: ids } }),
        store.list("intercompany_pairs", { where: { from_statement_line_id: ids } }),
        store.list("intercompany_pairs", { where: { to_statement_line_id: ids } }),
      ]);
      decided += holds.filter((h) => h.status !== "open" && h.status !== "dismissed").length + items.length + settlements.length + pairsFrom.length + pairsTo.length;
    }
    if (decided > 0) {
      throw new IngestError(
        `The new file does not contain ${plural(remove.length, "line")} of the statement on file for ${label}, and ${decided} of them already carry a decision (an approved or batched hold, a question, a settlement match or an intercompany pair). Replacing the statement would drop that work. ${refusal} Clear those decisions first, or check that this is the right file.`,
        "locked",
        { removed_lines: remove.length, decided },
      );
    }
  }
  return { account, entity, period, opening: balances.opening, ending: balances.ending, start: balances.start, end: balances.end, keep, remove, add, earlier, hadStatement };
}

async function applyStatement(store: Store, plan: StatementPlan, documentId: ID): Promise<AccountPeriod> {
  const { account, entity, period } = plan;
  for (const ids of chunks(plan.remove.map((l) => l.id))) {
    // Derived rows of the lines being replaced: matches, and holds nobody has decided.
    await store.remove("reconciliation_matches", { statement_line_id: ids });
    await store.remove("hold_items", { statement_line_id: ids, status: ["open", "dismissed"] });
    await store.remove("statement_lines", { id: ids });
  }
  for (const k of plan.keep) {
    const patch: Partial<StatementLine> = {};
    if (k.existing.line_no !== k.line_no) patch.line_no = k.line_no;
    if (k.existing.document_id !== documentId) patch.document_id = documentId;
    if (k.existing.running_balance_cents !== k.incoming.running_balance_cents) patch.running_balance_cents = k.incoming.running_balance_cents;
    if (k.existing.check_number !== k.incoming.check_number) patch.check_number = k.incoming.check_number;
    if (k.existing.ocr_flag !== k.incoming.ocr_flag) patch.ocr_flag = k.incoming.ocr_flag;
    if (k.existing.ocr_note !== k.incoming.ocr_note) patch.ocr_note = k.incoming.ocr_note;
    if (k.existing.description !== k.incoming.description) patch.description = k.incoming.description;
    if (Object.keys(patch).length > 0) await store.update("statement_lines", k.existing.id, patch);
  }
  const rows: NewRow<"statement_lines">[] = plan.add.map(({ line_no, incoming }) => ({
    document_id: documentId,
    account_id: account.id,
    entity_id: entity.id,
    period,
    line_no,
    ...incoming,
  }));
  for (const part of chunks(rows, 500)) await store.insert("statement_lines", part);

  const ap = await ensureAccountPeriod(store, account, entity, period);
  // The tie-out on file was run against the earlier lines. Its matches are derived and are rebuilt by the next run.
  await store.remove("reconciliation_matches", { account_period_id: ap.id });
  return store.update("account_periods", ap.id, {
    statement_document_id: documentId,
    statement_start_date: plan.start,
    statement_end_date: plan.end,
    opening_balance_cents: plan.opening,
    ending_balance_cents: plan.ending,
    tieout_run_at: null,
    unexplained_cents: null,
    updated_at: nowIso(),
  });
}

interface StatementOutcome {
  status: ParseStatus;
  summary: ParseSummary;
  message: string;
  notes: string[];
  detail: Record<string, unknown>;
}

function statementOutcome(
  plan: StatementPlan,
  amounts: number[],
  issues: ParseIssue[],
  parser: "csv" | "claude",
  model: string | null,
): StatementOutcome {
  const foot = footCheck(plan.opening, plan.ending, amounts);
  const ambiguities = reviewNotes(issues);
  if (foot.checked && !foot.balances_foot) {
    ambiguities.unshift({
      line_no: null,
      note: `The statement does not foot. Opening ${formatUsd(plan.opening)} plus ${plural(amounts.length, "line")} (${formatUsd(foot.sum_cents)}) gives ${formatUsd(foot.expected_ending_cents)}, but the ending balance is ${formatUsd(plan.ending)}: a variance of ${formatUsd(foot.foot_variance_cents)}. Nothing was adjusted.`,
    });
  }
  const summary: ParseSummary = {
    line_count: amounts.length,
    opening_balance_cents: plan.opening,
    ending_balance_cents: plan.ending,
    statement_end_date: plan.end,
    ambiguities,
    parser,
  };
  if (foot.checked) {
    summary.balances_foot = foot.balances_foot === true;
    summary.foot_variance_cents = foot.foot_variance_cents ?? 0;
  }
  if (model) summary.model = model;
  const status: ParseStatus = foot.balances_foot === true && ambiguities.length === 0 ? "parsed" : "needs_review";
  const label = `${accountLabel(plan.entity, plan.account)}, ${periodLabel(plan.period)}`;
  const footText = !foot.checked
    ? "The foot check could not run: a balance is missing."
    : foot.balances_foot
      ? "It foots."
      : `It does not foot: variance ${formatUsd(foot.foot_variance_cents)}.`;
  const replaced = plan.hadStatement ? ` Replaced the statement on file (${plan.keep.length} lines unchanged, ${plan.add.length} added, ${plan.remove.length} removed).` : "";
  return {
    status,
    summary,
    message: `Read ${plural(amounts.length, "line")} for ${label}. Opening ${formatUsd(plan.opening)}, ending ${formatUsd(plan.ending)}. ${footText}${replaced}`,
    notes: ambiguities.map((a) => (a.line_no ? `Line ${a.line_no}: ${a.note}` : a.note)),
    detail: {
      line_count: amounts.length,
      opening_balance_cents: plan.opening,
      ending_balance_cents: plan.ending,
      balances_foot: foot.balances_foot,
      foot_variance_cents: foot.foot_variance_cents,
      kept: plan.keep.length,
      added: plan.add.length,
      removed: plan.remove.length,
      replaced_document_id: plan.hadStatement ? (plan.earlier?.id ?? null) : null,
    },
  };
}

// ================================================================ QBO register exports

interface RegisterPlan {
  account: Account;
  entity: Entity;
  period: Period;
  parsed: ParsedRegister;
  window: { start: ISODate; end: ISODate };
  keep: { existing: QboTransaction; incoming: ParsedQboRow }[];
  remove: QboTransaction[];
  add: ParsedQboRow[];
  qboBalance: number | null;
  cutoff: ISODate | null;
  verified: boolean;
  issues: ParseIssue[];
}

const effective = (t: { amount_cents: number; is_voided: boolean }) => (t.is_voided ? 0 : t.amount_cents);
const squash = (s: string | null) => (s ?? "").toLowerCase().replace(/\s+/g, " ").trim();

async function planRegister(
  store: Store,
  ctx: { account: Account; entity: Entity; period: Period },
  parsed: ParsedRegister,
  cutoffInput: ISODate | null,
): Promise<RegisterPlan> {
  const { account, entity, period } = ctx;
  const label = `${accountLabel(entity, account)}, ${periodLabel(period)}`;
  const ap = await store.find("account_periods", { account_id: account.id, period });
  const cfg = statementWindow(account, period);
  const window = { start: ap?.statement_start_date ?? cfg.start, end: ap?.statement_end_date ?? cfg.end };
  const issues = [...parsed.issues];

  const rows = parsed.rows.filter((r) => r.txn_date >= window.start && r.txn_date <= window.end);
  const before = parsed.rows.filter((r) => r.txn_date < window.start).length;
  const after = parsed.rows.filter((r) => r.txn_date > window.end).length;
  if (parsed.rows.length > 0 && rows.length === 0) {
    throw new IngestError(
      `None of the ${plural(parsed.rows.length, "row")} in this export (dated ${formatDate(parsed.first_date, { year: true })} to ${formatDate(parsed.last_date, { year: true })}) fall in the statement window for ${label}: ${formatDate(window.start, { year: true })} to ${formatDate(window.end, { year: true })}. Change the month and upload again. Nothing was stored.`,
      "invalid",
    );
  }
  if (parsed.rows.length === 0) {
    issues.push({ line_no: null, severity: "review", note: "The export has no transactions for this register. Confirm the date range of the export covers the month." });
  }
  if (before > 0) {
    issues.push({
      line_no: null,
      severity: "note",
      note: `${plural(before, "row")} dated before ${formatDate(window.start, { year: true })} belong to an earlier month and were not imported. Upload the export for that month separately.`,
    });
  }
  if (after > 0) {
    issues.push({
      line_no: null,
      severity: "note",
      note: `${plural(after, "row")} dated after ${formatDate(window.end, { year: true })} belong to a later month and were not imported here.`,
    });
  }

  // Rows that are the same transaction as one already on file keep their row and reference,
  // so matches, adjustments and the drift fingerprint keep pointing at the same thing.
  const existing = await store.list("qbo_transactions", { where: { account_id: account.id, period } });
  const left = new Set(existing);
  const keep: RegisterPlan["keep"] = [];
  let pending = rows;
  const pass = (keyNew: (r: ParsedQboRow) => string | null, keyOld: (t: QboTransaction) => string | null) => {
    const pool = new Map<string, QboTransaction[]>();
    for (const t of left) {
      const k = keyOld(t);
      if (k !== null) pool.set(k, [...(pool.get(k) ?? []), t]);
    }
    const rest: ParsedQboRow[] = [];
    for (const r of pending) {
      const k = keyNew(r);
      const hit = k === null ? undefined : pool.get(k)?.shift();
      if (hit) {
        keep.push({ existing: hit, incoming: r });
        left.delete(hit);
      } else rest.push(r);
    }
    pending = rest;
  };
  pass(
    (r) => `${r.txn_date}|${r.amount_cents}|${r.doc_num ?? ""}|${squash(r.payee)}|${squash(r.memo)}`,
    (t) => `${t.txn_date}|${effective(t)}|${t.doc_num ?? ""}|${squash(t.payee)}|${squash(t.memo)}`,
  );
  pass(
    (r) => (r.doc_num ? r.doc_num : null),
    (t) => (t.doc_num ? t.doc_num : null),
  );
  pass(
    (r) => `${r.txn_date}|${r.amount_cents}`,
    (t) => `${t.txn_date}|${effective(t)}`,
  );
  pass(
    (r) => r.row_ref,
    (t) => t.row_ref,
  );

  // New rows must not reuse a reference a kept row already holds.
  const used = new Set(keep.map((k) => k.existing.row_ref));
  const add = pending.map((r) => {
    let ref = r.row_ref;
    for (let n = 2; used.has(ref); n++) ref = `${r.row_ref}-${n}`;
    used.add(ref);
    return ref === r.row_ref ? r : { ...r, row_ref: ref };
  });

  const cutoff = cutoffInput ?? parsed.last_date ?? null;
  if (cutoff && cutoff < window.start) {
    issues.push({ line_no: null, severity: "review", note: `The feed cutoff date ${formatDate(cutoff, { year: true })} is before the statement window starts. Every statement line will be treated as waiting in For Review.` });
  }
  return {
    account,
    entity,
    period,
    parsed,
    window,
    keep,
    remove: [...left],
    add,
    qboBalance: registerBalanceAsOf(parsed, window.end),
    cutoff,
    verified: ap?.recon_status === "verified",
    issues,
  };
}

async function applyRegister(store: Store, plan: RegisterPlan, documentId: ID): Promise<void> {
  const { account, entity, period } = plan;
  for (const ids of chunks(plan.remove.map((t) => t.id))) {
    await store.remove("reconciliation_matches", { qbo_transaction_id: ids });
    const holds = await store.list("hold_items", { where: { qbo_transaction_id: ids } });
    for (const h of holds) await store.update("hold_items", h.id, { qbo_transaction_id: null });
    await store.remove("qbo_transactions", { id: ids });
  }
  for (const { existing, incoming } of plan.keep) {
    // QBO shows a voided transaction as 0.00. The amount it had before the void is kept on file,
    // flagged as voided, so a void of something that already cleared the bank stays visible.
    const amount = incoming.is_voided && incoming.amount_cents === 0 && existing.amount_cents !== 0 ? existing.amount_cents : incoming.amount_cents;
    // A split shows as -Split- in the export. Categories already on file for it are left alone.
    const category = incoming.category === null && existing.splits ? existing.category : incoming.category;
    const patch: Partial<QboTransaction> = {};
    if (existing.document_id !== documentId) patch.document_id = documentId;
    if (existing.txn_date !== incoming.txn_date) patch.txn_date = incoming.txn_date;
    if (existing.txn_type !== incoming.txn_type) patch.txn_type = incoming.txn_type;
    if (existing.doc_num !== incoming.doc_num) patch.doc_num = incoming.doc_num;
    if (existing.payee !== incoming.payee) patch.payee = incoming.payee;
    if (existing.memo !== incoming.memo) patch.memo = incoming.memo;
    if (existing.category !== category) patch.category = category;
    if (existing.amount_cents !== amount) patch.amount_cents = amount;
    if (existing.cleared_status !== incoming.cleared_status) patch.cleared_status = incoming.cleared_status;
    if (existing.is_voided !== incoming.is_voided) patch.is_voided = incoming.is_voided;
    if (Object.keys(patch).length > 0) await store.update("qbo_transactions", existing.id, patch);
  }
  const rows: NewRow<"qbo_transactions">[] = plan.add.map((r) => ({
    document_id: documentId,
    entity_id: entity.id,
    account_id: account.id,
    period,
    row_ref: r.row_ref,
    txn_date: r.txn_date,
    txn_type: r.txn_type,
    doc_num: r.doc_num,
    payee: r.payee,
    memo: r.memo,
    category: r.category,
    amount_cents: r.amount_cents,
    splits: null,
    cleared_status: r.cleared_status,
    is_voided: r.is_voided,
  }));
  for (const part of chunks(rows, 500)) await store.insert("qbo_transactions", part);

  const ap = await ensureAccountPeriod(store, account, entity, period);
  // A verified month keeps its reconciliation exactly as it was signed off. The rows on file are
  // refreshed so the closed-period drift check can compare them with the register that was reconciled.
  if (plan.verified) return;
  await store.remove("reconciliation_matches", { account_period_id: ap.id });
  const patch: Partial<AccountPeriod> = { tieout_run_at: null, unexplained_cents: null, updated_at: nowIso() };
  // Without a balance in the export, the QBO balance on file is left as it is.
  if (plan.qboBalance !== null) patch.qbo_balance_cents = plan.qboBalance;
  if (plan.cutoff) patch.feed_cutoff_date = plan.cutoff;
  await store.update("account_periods", ap.id, patch);
}

// ================================================================ reports and account list

async function applyReport(store: Store, entity: Entity, period: Period, parsed: ParsedReport, documentId: ID): Promise<{ replaced: number }> {
  const old = await store.list("report_lines", { where: { entity_id: entity.id, period, report: parsed.report } });
  // Tags the app added to the earlier export (tour project, intercompany) carry over when the account is unambiguous.
  const byAccount = new Map<string, typeof old>();
  for (const l of old) {
    const key = `${l.section}|${l.account_name.toLowerCase()}`;
    byAccount.set(key, [...(byAccount.get(key) ?? []), l]);
  }
  const rows: NewRow<"report_lines">[] = parsed.lines.map((l) => {
    const prior = byAccount.get(`${l.section}|${l.account_name.toLowerCase()}`);
    const one = prior && prior.length === 1 ? prior[0] : null;
    return {
      entity_id: entity.id,
      period,
      report: parsed.report,
      section: l.section,
      account_name: l.account_name,
      amount_cents: l.amount_cents,
      ytd_cents: l.ytd_cents,
      project: one?.project ?? null,
      is_intercompany: one?.is_intercompany ?? /^(due (from|to)|intercompany)\b/i.test(l.account_name),
      sort_order: l.sort_order,
      document_id: documentId,
    };
  });
  const replaced = await store.remove("report_lines", { entity_id: entity.id, period, report: parsed.report });
  for (const part of chunks(rows, 500)) await store.insert("report_lines", part);
  return { replaced };
}

async function applyAccountList(
  store: Store,
  entity: Entity,
  parsed: ParsedAccountList,
  markMissingInactive: boolean,
): Promise<{ added: number; updated: number; unchanged: number; missing: number; deactivated: number }> {
  const existing = await store.list("coa_accounts", { where: { entity_id: entity.id } });
  const byName = new Map(existing.map((c) => [c.name.toLowerCase(), c]));
  const seen = new Set<string>();
  const inserts: NewRow<"coa_accounts">[] = [];
  let updated = 0;
  let unchanged = 0;
  for (const a of parsed.accounts) {
    const key = a.name.toLowerCase();
    seen.add(key);
    const cur = byName.get(key);
    if (!cur) {
      inserts.push({ entity_id: entity.id, name: a.name, account_type: a.account_type, detail_type: a.detail_type, number: a.number, is_balance_sheet: a.is_balance_sheet, is_active: true });
      continue;
    }
    const patch: Partial<typeof cur> = {};
    if (cur.account_type !== a.account_type) patch.account_type = a.account_type;
    if (cur.is_balance_sheet !== a.is_balance_sheet) patch.is_balance_sheet = a.is_balance_sheet;
    // A blank cell in the export does not erase a detail type or number already on file.
    if (a.detail_type !== null && cur.detail_type !== a.detail_type) patch.detail_type = a.detail_type;
    if (a.number !== null && cur.number !== a.number) patch.number = a.number;
    if (!cur.is_active) patch.is_active = true;
    if (Object.keys(patch).length > 0) {
      await store.update("coa_accounts", cur.id, patch);
      updated++;
    } else unchanged++;
  }
  if (inserts.length > 0) await store.insert("coa_accounts", inserts);
  const missing = existing.filter((c) => c.is_active && !seen.has(c.name.toLowerCase()));
  let deactivated = 0;
  if (markMissingInactive) {
    for (const c of missing) {
      await store.update("coa_accounts", c.id, { is_active: false });
      deactivated++;
    }
  }
  return { added: inserts.length, updated, unchanged, missing: missing.length, deactivated };
}

// ================================================================ upload

type Plan =
  | { kind: "excluded"; reason: string }
  | { kind: "statement_csv"; plan: StatementPlan; issues: ParseIssue[]; signRule: string; amounts: number[] }
  | { kind: "statement_pdf"; llm: boolean; onFile: string | null }
  | { kind: "register"; plan: RegisterPlan }
  | { kind: "report"; parsed: ParsedReport }
  | { kind: "account_list"; parsed: ParsedAccountList }
  | { kind: "supporting"; readFacts: boolean };

async function buildPlan(store: Store, ctx: Context, input: UploadInput): Promise<Plan> {
  const { entity, account, period, docType, kind } = ctx;
  if (entity.is_excluded) {
    return { kind: "excluded", reason: `${entity.name} is excluded from the close${entity.exclusion_reason ? ` (${entity.exclusion_reason})` : ""}` };
  }
  if (account?.is_excluded && (isStatementType(docType) || isRegisterType(docType))) {
    return { kind: "excluded", reason: `${account.name} ${maskAccount(account.account_mask)} is excluded from the close${account.exclusion_reason ? ` (${account.exclusion_reason})` : ""}` };
  }

  if (isStatementType(docType) && account && period) {
    const scope = { account, entity, period };
    if (kind === "pdf") {
      // Refuse before storing when the month is verified, or already has a statement and the re-upload is not confirmed.
      const slot = await statementSlot(store, scope, Boolean(input.replace), "Nothing was stored.");
      return { kind: "statement_pdf", llm: llmAvailable(), onFile: slot.hadStatement ? `${accountLabel(entity, account)}, ${periodLabel(period)}` : null };
    }
    const text = readText(ctx, input.bytes);
    refuseOtherAccount(ctx.fileName, text, entity, account);
    const parsed = parseOrRefuse(() => parseStatementCsv(text, { accountType: account.account_type, cardAmounts: input.cardAmounts }));
    const dates = checkStatementDates(scope, parsed.lines.map((l) => l.posted_date), parsed.stated_start_date, parsed.stated_end_date);
    const incoming: IncomingLine[] = parsed.lines.map((l) => ({
      posted_date: l.posted_date,
      amount_cents: l.amount_cents,
      description: l.description,
      running_balance_cents: l.running_balance_cents,
      check_number: l.check_number,
      ocr_flag: false,
      ocr_note: null,
    }));
    const plan = await planStatement(
      store,
      scope,
      incoming,
      { opening: parsed.opening_balance_cents, ending: parsed.ending_balance_cents, start: dates.start, end: dates.end },
      Boolean(input.replace),
    );
    return { kind: "statement_csv", plan, issues: [...parsed.issues, ...dates.issues], signRule: parsed.sign_rule, amounts: incoming.map((l) => l.amount_cents) };
  }

  if (isRegisterType(docType) && account && period) {
    const parsed = parseOrRefuse(() =>
      parseQboRegister(readText(ctx, input.bytes), {
        kind: docType === "qbo_transaction_detail" ? "detail" : "list",
        accountType: account.account_type,
        accountNames: [account.qbo_account_name, account.name].filter((n): n is string => Boolean(n)),
        accountMask: account.account_mask,
        strictName: Boolean(account.qbo_account_name),
      }),
    );
    return { kind: "register", plan: await planRegister(store, { account, entity, period }, parsed, input.feedCutoffDate ?? null) };
  }

  if (isReportType(docType) && period) {
    const report = docType === "qbo_pnl" ? "pnl" : "balance_sheet";
    const parsed = parseOrRefuse(() => parseQboReport(readText(ctx, input.bytes), { report, period }));
    if (parsed.title_period && parsed.title_period !== period) {
      throw new IngestError(
        `This ${DOC_TYPE_LABEL[docType]} is for ${periodLabel(parsed.title_period, { long: true })} but it was uploaded for ${periodLabel(period, { long: true })}. Change the month, or export the right month from QBO. Nothing was stored.`,
        "invalid",
      );
    }
    if (parsed.company && !sameCompany(parsed.company, entity)) {
      parsed.issues.push({
        line_no: null,
        severity: "review",
        note: `The export is titled "${parsed.company}", which does not match ${entity.name}${entity.qbo_company_name ? ` (QBO company "${entity.qbo_company_name}")` : ""}. Confirm it was exported from the right QBO company.`,
      });
    }
    return { kind: "report", parsed };
  }

  if (docType === "qbo_account_list") {
    const parsed = parseOrRefuse(() => parseQboAccountList(readText(ctx, input.bytes)));
    if (parsed.company && !sameCompany(parsed.company, entity)) {
      parsed.issues.push({
        line_no: null,
        severity: "review",
        note: `The export is titled "${parsed.company}", which does not match ${entity.name}. Confirm it was exported from the right QBO company.`,
      });
    }
    return { kind: "account_list", parsed };
  }

  return { kind: "supporting", readFacts: kind === "pdf" && llmAvailable() };
}

function sameCompany(title: string, entity: Entity): boolean {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/\b(llc|inc|co|corp|ltd|the)\b/g, "")
      .replace(/[^a-z0-9]+/g, "");
  const t = norm(title);
  return [entity.name, entity.short_name, entity.qbo_company_name].some((n) => n && (norm(n) === t || (t.length > 3 && (norm(n).includes(t) || t.includes(norm(n))))));
}

/**
 * Take one uploaded file through the vault. Throws `IngestError` when the upload
 * is refused, in which case nothing was stored unless the message says otherwise.
 */
export async function ingestUpload(store: Store, user: SessionUser, input: UploadInput): Promise<IngestResult> {
  const ctx = await resolveContext(store, input);
  const { client, entity, account, period, docType } = ctx;

  const sha256 = sha256Hex(input.bytes);
  const earlier = await store.find("documents", { entity_id: entity.id, sha256 });
  // A file whose read failed can be uploaded again: the same row is reused.
  if (earlier && earlier.parse_status !== "failed") {
    throw new IngestError(
      `This exact file is already in the vault for ${entity.name}: "${earlier.file_name}", uploaded ${formatDate(earlier.uploaded_at.slice(0, 10), { year: true })} by ${earlier.uploaded_by}. Nothing was stored.`,
      "duplicate",
      { document_id: earlier.id, file_name: earlier.file_name, uploaded_at: earlier.uploaded_at },
    );
  }

  const plan = await buildPlan(store, ctx, input);

  const storagePath = `${client.id}/${entity.id}/${period ?? "undated"}/${sha256.slice(0, 12)}-${safeFileName(ctx.fileName)}`;
  await store.putFile(storagePath, input.bytes, ctx.mime);
  const base = {
    account_id: account?.id ?? null,
    period,
    doc_type: docType,
    file_name: ctx.fileName,
    mime_type: ctx.mime,
    size_bytes: input.bytes.byteLength,
    storage_path: storagePath,
    parse_status: "pending" as ParseStatus,
    parse_summary: null,
    parse_error: null,
    uploaded_by: user.name,
    uploaded_at: nowIso(),
  };
  let doc = earlier
    ? await store.update("documents", earlier.id, base)
    : (await store.insert("documents", [{ client_id: client.id, entity_id: entity.id, sha256, ...base }]))[0];

  const where = `${entity.short_name}${account ? ` ${account.name} ${maskAccount(account.account_mask)}` : ""}${period ? `, ${periodLabel(period)}` : ""}`;
  await audit(store, user, {
    action: "document.upload",
    subject_type: "document",
    subject_id: doc.id,
    client_id: client.id,
    entity_id: entity.id,
    summary: `Uploaded ${typeText(docType)} "${ctx.fileName}" for ${where}`,
    detail: { doc_type: docType, account_id: account?.id ?? null, period, size_bytes: input.bytes.byteLength, sha256_prefix: sha256.slice(0, 12), re_upload: Boolean(input.replace) },
  });

  const finish = async (
    status: ParseStatus,
    summary: ParseSummary | null,
    outcome: IngestOutcome,
    message: string,
    notes: string[],
    detail: Record<string, unknown>,
    job: Job | null = null,
  ): Promise<IngestResult> => {
    doc = await store.update("documents", doc.id, { parse_status: status, parse_summary: summary, parse_error: null });
    await audit(store, user, {
      action: "document.parse",
      subject_type: "document",
      subject_id: doc.id,
      client_id: client.id,
      entity_id: entity.id,
      summary: `"${ctx.fileName}": ${message}`,
      detail: { status, ...detail },
    });
    if (period) await refreshCloseStatus(store, entity.id, period);
    return { document: doc, job: job ? publicJob(job) : null, outcome, message, notes };
  };

  switch (plan.kind) {
    case "excluded":
      return finish("not_applicable", null, "stored", `Stored, not read: ${plan.reason}. Nothing was added to a close.`, [], { excluded: true });

    case "statement_csv": {
      await applyStatement(store, plan.plan, doc.id);
      const out = statementOutcome(plan.plan, plan.amounts, plan.issues, "csv", null);
      return finish(out.status, out.summary, out.status === "parsed" ? "parsed" : "needs_review", out.message, out.notes, {
        ...out.detail,
        sign_rule: plan.signRule,
        notes: plainNotes(plan.issues),
      });
    }

    case "statement_pdf": {
      if (!plan.llm) {
        const needsKey = "Stored, not read. PDF statements are read by Claude, which needs the Claude API key (ANTHROPIC_API_KEY).";
        const stored = await finish(
          "pending",
          null,
          "pending",
          // An unread PDF cannot take the place of a statement that was read: the one on file stays.
          plan.onFile
            ? `${needsKey} The statement already on file for ${plan.onFile} was left as it is. To replace it, upload the bank's CSV download for this month.`
            : `${needsKey} Upload the bank's CSV download for this month instead, or enter the statement balances by hand on the document row.`,
          [],
          { reason: "claude_not_configured", statement_on_file: plan.onFile !== null },
        );
        return { ...stored, balancesByHand: plan.onFile === null };
      }
      const job = await createParseJob(store, doc, Boolean(input.replace));
      return finish("parsing", null, "queued", "Stored. Claude is reading the statement page by page.", [], { job_id: job.id }, job);
    }

    case "register": {
      const p = plan.plan;
      await applyRegister(store, p, doc.id);
      // A fresh register is the moment a change to a closed month becomes visible, so the
      // closed-period drift check runs on every register upload. It only raises alerts.
      const drift = await checkDrift(store, user, [p.entity.id]);
      const drifted = drift.months.filter((m) => m.account_id === p.account.id);
      const driftText =
        drifted.length > 0
          ? ` Closed-period drift: the register for ${drifted.map((m) => periodLabel(m.period)).join(", ")} no longer matches the one that was reconciled. Open the alert on Tie-Out and restore the closed month in QBO.`
          : "";
      const ambiguities = reviewNotes(p.issues);
      const count = p.keep.length + p.add.length;
      const summary: ParseSummary = { line_count: count, parser: "csv", ambiguities };
      if (p.qboBalance !== null) {
        summary.ending_balance_cents = p.qboBalance;
        summary.statement_end_date = p.window.end;
      }
      const label = `${accountLabel(p.entity, p.account)}, ${periodLabel(p.period)}`;
      const balanceText =
        p.qboBalance === null ? "The export carries no register balance, so the QBO balance on file was not changed." : `QBO balance ${formatUsd(p.qboBalance)} as of ${formatDate(p.window.end, { year: true })}.`;
      const verifiedText = p.verified ? " This month is verified: its reconciliation was left as signed off, and the drift check compares these rows with it." : "";
      const cutoffText = p.cutoff && !p.verified ? ` Feed cutoff ${formatDate(p.cutoff, { year: true })}.` : "";
      const status: ParseStatus = ambiguities.length === 0 ? "parsed" : "needs_review";
      return finish(
        status,
        summary,
        status === "parsed" ? "parsed" : "needs_review",
        `Read ${plural(count, "QBO row")} for ${label} (${p.keep.length} already on file, ${p.add.length} new, ${p.remove.length} no longer in QBO). ${balanceText}${cutoffText}${verifiedText}${driftText}`,
        ambiguities.map((a) => a.note),
        {
          rows: count,
          kept: p.keep.length,
          added: p.add.length,
          removed: p.remove.length,
          qbo_balance_cents: p.qboBalance,
          feed_cutoff_date: p.cutoff,
          register: p.parsed.group_name,
          verified_month: p.verified,
          drifted_months: drifted.map((m) => m.period),
          notes: plainNotes(p.issues),
        },
      );
    }

    case "report": {
      const { replaced } = await applyReport(store, entity, period!, plan.parsed, doc.id);
      const ambiguities = reviewNotes(plan.parsed.issues);
      const status: ParseStatus = ambiguities.length === 0 ? "parsed" : "needs_review";
      const name = plan.parsed.report === "pnl" ? "Profit and Loss" : "Balance Sheet";
      return finish(
        status,
        { line_count: plan.parsed.lines.length, parser: "csv", ambiguities },
        status === "parsed" ? "parsed" : "needs_review",
        `Read ${plural(plan.parsed.lines.length, "line")} of the ${name} for ${entity.short_name}, ${periodLabel(period!)}${replaced > 0 ? `, replacing ${plural(replaced, "line")} from the earlier export` : ""}. Amounts from the "${plan.parsed.amount_column}" column${plan.parsed.ytd_column ? `, year to date from "${plan.parsed.ytd_column}"` : ""}.`,
        ambiguities.map((a) => a.note),
        { report: plan.parsed.report, lines: plan.parsed.lines.length, replaced, section_totals: plan.parsed.section_totals },
      );
    }

    case "account_list": {
      const res = await applyAccountList(store, entity, plan.parsed, Boolean(input.markMissingInactive));
      const ambiguities = reviewNotes(plan.parsed.issues);
      if (res.missing > 0 && !input.markMissingInactive) {
        ambiguities.push({
          line_no: null,
          note: `${plural(res.missing, "account")} on file ${res.missing === 1 ? "is" : "are"} not in this list and ${res.missing === 1 ? "was" : "were"} left active. Upload again with "mark missing accounts inactive" ticked to retire them.`,
        });
      }
      const status: ParseStatus = reviewNotes(plan.parsed.issues).length === 0 ? "parsed" : "needs_review";
      return finish(
        status,
        { line_count: plan.parsed.accounts.length, parser: "csv", ambiguities },
        status === "parsed" ? "parsed" : "needs_review",
        `Read ${plural(plan.parsed.accounts.length, "account")} for ${entity.short_name}: ${res.added} added, ${res.updated} updated, ${res.unchanged} unchanged${res.deactivated > 0 ? `, ${res.deactivated} marked inactive` : ""}. No account was deleted.`,
        ambiguities.map((a) => a.note),
        { ...res },
      );
    }

    case "supporting": {
      if (!plan.readFacts) {
        return finish("not_applicable", null, "stored", `Stored as supporting evidence for ${where}.`, [], { facts: false });
      }
      const facts = await readFacts(store, doc, input.bytes);
      if (!facts.ok) {
        doc = await store.update("documents", doc.id, { parse_status: "failed", parse_error: facts.error });
        await audit(store, user, {
          action: "document.parse",
          subject_type: "document",
          subject_id: doc.id,
          client_id: client.id,
          entity_id: entity.id,
          summary: `"${ctx.fileName}": stored, but Claude could not read it: ${facts.error}`,
          detail: { status: "failed" },
        });
        return { document: doc, job: null, outcome: "stored", message: `Stored. Claude could not read it: ${facts.error}`, notes: [] };
      }
      return finish("parsed", facts.summary, "parsed", `Stored. Claude read it as: ${facts.summary.facts?.summary ?? "a supporting document"}`, [], { facts: true, model: facts.summary.model });
    }
  }
}

async function readFacts(
  store: Store,
  doc: DocumentRow,
  bytes: Uint8Array,
): Promise<{ ok: true; summary: ParseSummary } | { ok: false; error: string }> {
  try {
    const res = await extractDocumentFacts(store, Buffer.from(bytes).toString("base64"), doc.file_name, {
      client_id: doc.client_id,
      entity_id: doc.entity_id,
      period: doc.period,
    });
    const { model, ...facts } = res;
    return { ok: true, summary: { parser: "claude", model, facts } };
  } catch (err) {
    return { ok: false, error: toLlmError(err).message };
  }
}

// ================================================================ PDF statements (Claude, resumable)

/** Saved in `job.cursor.note` so a retry or a new request resumes where the last one stopped. */
interface PdfJobState {
  v: 1;
  replace: boolean;
  meta: StatementMeta | null;
  /** Page ranges, inclusive. A finished range is recorded in `cursor.processed_ids` as "from-to". */
  windows: [number, number][];
  /** Lines read so far, in page order. They reach the statement only when every page is in and the checks pass. */
  lines: ExtractedLine[];
  model: string | null;
}

const windowKey = (w: [number, number]) => `${w[0]}-${w[1]}`;

function readState(job: Job): PdfJobState {
  try {
    const parsed = JSON.parse(job.cursor?.note ?? "") as PdfJobState;
    if (parsed && parsed.v === 1) return parsed;
  } catch {
    // fall through to a fresh state
  }
  return { v: 1, replace: false, meta: null, windows: [], lines: [], model: null };
}

/** Runs of consecutive transaction pages, at most PAGES_PER_WINDOW pages each. */
export function planPageWindows(meta: Pick<StatementMeta, "page_count" | "transaction_pages">): [number, number][] {
  const count = Math.max(1, meta.page_count);
  let pages = [...new Set(meta.transaction_pages)].filter((p) => Number.isInteger(p) && p >= 1 && p <= count).sort((a, b) => a - b);
  if (pages.length === 0) pages = Array.from({ length: count }, (_, i) => i + 1);
  const windows: [number, number][] = [];
  let start = pages[0];
  let prev = pages[0];
  for (const p of pages.slice(1)) {
    if (p !== prev + 1 || p - start >= PAGES_PER_WINDOW) {
      windows.push([start, prev]);
      start = p;
    }
    prev = p;
  }
  windows.push([start, prev]);
  return windows;
}

async function createParseJob(store: Store, doc: DocumentRow, replace: boolean): Promise<Job> {
  const state: PdfJobState = { v: 1, replace, meta: null, windows: [], lines: [], model: null };
  const [job] = await store.insert("jobs", [
    {
      kind: "parse_document",
      entity_id: doc.entity_id,
      account_id: doc.account_id,
      period: doc.period,
      document_id: doc.id,
      status: "queued",
      // One step for the statement's cover facts, one per page window (known after the first step), one to check and save.
      total: 2,
      done: 0,
      cursor: { processed_ids: [], note: JSON.stringify(state) },
    },
  ]);
  return job;
}

/**
 * Start reading a stored PDF with Claude: a statement that was uploaded before
 * the API key was set, or a supporting document.
 */
export async function startExtraction(store: Store, user: SessionUser, documentId: ID): Promise<{ document: DocumentRow; job: PublicJob | null; message: string }> {
  const doc = await store.get("documents", documentId);
  if (!doc) throw new Error("That document could not be found.");
  if (!llmAvailable()) throw new Error("Claude is not configured. Add ANTHROPIC_API_KEY to read PDFs.");
  if (fileKind(doc.file_name, doc.mime_type) !== "pdf") throw new Error("Only PDFs are read by Claude.");
  const entity = await store.get("entities", doc.entity_id);
  if (!entity) throw new Error("That document's entity could not be found.");
  if (entity.is_excluded) throw new Error(`${entity.name} is excluded from the close, so its documents are stored and not read.`);

  if (isStatementType(doc.doc_type)) {
    if (!doc.account_id || !doc.period) throw new Error("This statement has no account or month. Upload it again with both.");
    if (doc.parse_status === "parsed" || doc.parse_status === "needs_review") throw new Error("This statement has already been read.");
    const running = await store.list("jobs", { where: { kind: "parse_document", document_id: doc.id, status: ["queued", "running"] } });
    const job = running[0] ?? (await createParseJob(store, doc, false));
    const updated = await store.update("documents", doc.id, { parse_status: "parsing", parse_error: null });
    await audit(store, user, {
      action: "document.parse_start",
      subject_type: "document",
      subject_id: doc.id,
      client_id: doc.client_id,
      entity_id: doc.entity_id,
      summary: `Started Claude extraction of "${doc.file_name}"`,
      detail: { job_id: job.id },
    });
    return { document: updated, job: publicJob(job), message: "Claude is reading the statement page by page." };
  }

  const bytes = await store.getFile(doc.storage_path);
  if (!bytes) throw new Error("The stored file could not be found, so it cannot be read. Upload it again.");
  const facts = await readFacts(store, doc, bytes);
  const updated = facts.ok
    ? await store.update("documents", doc.id, { parse_status: "parsed", parse_summary: facts.summary, parse_error: null })
    : await store.update("documents", doc.id, { parse_status: "failed", parse_error: facts.error });
  await audit(store, user, {
    action: "document.parse",
    subject_type: "document",
    subject_id: doc.id,
    client_id: doc.client_id,
    entity_id: doc.entity_id,
    summary: facts.ok ? `Claude read "${doc.file_name}": ${facts.summary.facts?.summary ?? ""}` : `Claude could not read "${doc.file_name}": ${facts.error}`,
    detail: { status: updated.parse_status },
  });
  if (!facts.ok) throw new Error(`Claude could not read it: ${facts.error}`);
  return { document: updated, job: null, message: "Claude read the document." };
}

/**
 * Advance a PDF statement job by as much as fits in the time budget and return it.
 * Safe to call again at any point: finished page windows are recorded in the cursor
 * and never read twice. A retryable Claude error leaves the job running until the
 * third failed attempt, then marks it failed with the error message.
 */
export async function stepParseJob(store: Store, user: SessionUser, jobId: ID, budgetMs = 40_000): Promise<Job> {
  const found = await store.get("jobs", jobId);
  if (!found) throw new Error("That job could not be found.");
  if (found.kind !== "parse_document") throw new Error("That job does not read a document.");
  if (found.status === "done" || found.status === "failed") return found;
  let job: Job = found;

  const state = readState(job);
  const processed = new Set(job.cursor?.processed_ids ?? []);
  const save = (patch: Partial<Job>) =>
    store.update("jobs", jobId, { ...patch, cursor: { processed_ids: [...processed], note: JSON.stringify(state) }, updated_at: nowIso() });
  const fail = async (message: string, doc: DocumentRow | null): Promise<Job> => {
    job = await save({ status: "failed", error: message });
    if (doc) {
      await store.update("documents", doc.id, { parse_status: "failed", parse_error: message });
      await audit(store, user, {
        action: "document.parse",
        subject_type: "document",
        subject_id: doc.id,
        client_id: doc.client_id,
        entity_id: doc.entity_id,
        summary: `"${doc.file_name}" could not be read: ${message}`,
        detail: { status: "failed", job_id: jobId },
      });
    }
    return job;
  };

  const doc = job.document_id ? await store.get("documents", job.document_id) : null;
  const account = doc?.account_id ? await store.get("accounts", doc.account_id) : null;
  const entity = doc ? await store.get("entities", doc.entity_id) : null;
  if (!doc || !account || !entity || !doc.period) return fail("The document, its account or its month could not be found.", doc);
  if (!llmAvailable()) return fail("Claude is not configured. Add ANTHROPIC_API_KEY, then retry.", doc);
  const bytes = await store.getFile(doc.storage_path);
  if (!bytes) return fail("The stored file could not be found. Upload the statement again.", doc);

  const scope = { account, entity, period: doc.period };
  const llmScope = { client_id: doc.client_id, entity_id: doc.entity_id, period: doc.period, job_id: jobId };
  const base64 = Buffer.from(bytes).toString("base64");
  const started = Date.now();

  try {
    if (!state.meta) {
      const meta = await extractStatementMeta(store, base64, doc.file_name, account.account_type, llmScope);
      const mask = (meta.account_last4 ?? "").replace(/\D/g, "");
      if (mask && mask !== account.account_mask.replace(/\D/g, "")) {
        return fail(
          `The statement is for an account ending ${mask}, but it was uploaded to ${accountLabel(entity, account)}. Upload it to the right account. Nothing was imported.`,
          doc,
        );
      }
      // Refuses a statement for another month before any page is read.
      checkStatementDates(scope, [], meta.statement_start_date, meta.statement_end_date, "Nothing was imported.");
      state.meta = meta;
      state.model = meta.model;
      state.windows = planPageWindows(meta);
      job = await save({ status: "running", total: state.windows.length + 2, done: 1, attempts: 0, error: null });
    }
    const meta = state.meta;

    for (const w of state.windows) {
      if (processed.has(windowKey(w))) continue;
      if (Date.now() - started > budgetMs) return job;
      const res = await extractStatementPages(
        store,
        base64,
        doc.file_name,
        account.account_type,
        w[0],
        w[1],
        { start: meta.statement_start_date, end: meta.statement_end_date },
        llmScope,
      );
      state.lines.push(...res.lines);
      state.model = res.model;
      processed.add(windowKey(w));
      job = await save({ status: "running", done: 1 + processed.size, attempts: 0, error: null });
    }

    // ---- every page is in: check and save
    if (state.lines.length === 0) return fail("Claude found no transactions in this PDF. Check that it is a statement, or upload the bank's CSV.", doc);
    const ordered = state.lines.map((l, i) => ({ l, i })).sort((a, b) => a.l.page - b.l.page || a.i - b.i);
    const incoming: IncomingLine[] = ordered.map(({ l }) => ({
      posted_date: l.posted_date,
      amount_cents: l.amount_cents,
      description: l.description,
      running_balance_cents: l.running_balance_cents,
      check_number: l.check_number,
      ocr_flag: l.ocr_flag,
      ocr_note: l.ocr_flag ? (l.ocr_note ?? "Claude was not sure of this line. Check it against the statement.") : null,
    }));
    const dates = checkStatementDates(scope, incoming.map((l) => l.posted_date), meta.statement_start_date, meta.statement_end_date, "Nothing was imported.");
    const issues: ParseIssue[] = [...dates.issues];
    incoming.forEach((l, i) => {
      if (l.ocr_flag) issues.push({ line_no: i + 1, severity: "review", note: l.ocr_note ?? "Check this line against the statement." });
    });
    if (meta.notes.trim()) issues.push({ line_no: null, severity: "review", note: `Claude noted: ${meta.notes.trim()}` });
    if (meta.opening_balance_cents === null || meta.ending_balance_cents === null) {
      issues.push({ line_no: null, severity: "review", note: "Claude could not read the opening or ending balance from the statement. Enter the balances by hand to run the foot check." });
    }
    const plan = await planStatement(
      store,
      scope,
      incoming,
      { opening: meta.opening_balance_cents, ending: meta.ending_balance_cents, start: dates.start, end: dates.end },
      state.replace,
      "Nothing was imported.",
    );
    await applyStatement(store, plan, doc.id);
    const out = statementOutcome(plan, incoming.map((l) => l.amount_cents), issues, "claude", state.model);
    await store.update("documents", doc.id, { parse_status: out.status, parse_summary: out.summary, parse_error: null });
    await audit(store, user, {
      action: "document.parse",
      subject_type: "document",
      subject_id: doc.id,
      client_id: doc.client_id,
      entity_id: doc.entity_id,
      summary: `"${doc.file_name}": ${out.message}`,
      detail: { status: out.status, ...out.detail, pages: meta.page_count, model: state.model, job_id: jobId },
    });
    await refreshCloseStatus(store, entity.id, doc.period);
    // The staged lines are in the statement now, so the cursor no longer needs to carry them.
    state.lines = [];
    job = await save({ status: "done", done: state.windows.length + 2, total: state.windows.length + 2, attempts: 0, error: null });
    return job;
  } catch (err) {
    if (err instanceof IngestError) return fail(err.message, doc);
    const e = toLlmError(err);
    const attempts = job.attempts + 1;
    if (e instanceof LlmError && e.retryable && attempts < MAX_ATTEMPTS) {
      job = await save({ status: "running", attempts, error: e.message });
      return job;
    }
    job = await save({ attempts });
    return fail(e.message, doc);
  }
}

/** Put a failed PDF job back in the queue. It resumes from the last finished page window. */
export async function retryParseJob(store: Store, user: SessionUser, jobId: ID): Promise<Job> {
  const job = await store.get("jobs", jobId);
  if (!job) throw new Error("That job could not be found.");
  if (job.kind !== "parse_document") throw new Error("That job does not read a document.");
  if (job.status !== "failed") return job;
  if (job.document_id) {
    const doc = await store.get("documents", job.document_id);
    if (doc) {
      await store.update("documents", doc.id, { parse_status: "parsing", parse_error: null });
      await audit(store, user, {
        action: "document.parse_retry",
        subject_type: "document",
        subject_id: doc.id,
        client_id: doc.client_id,
        entity_id: doc.entity_id,
        summary: `Retried Claude extraction of "${doc.file_name}"`,
        detail: { job_id: job.id },
      });
    }
  }
  return store.update("jobs", job.id, { status: "queued", attempts: 0, error: null, updated_at: nowIso() });
}

// ================================================================ manual balances and review

export interface ManualBalancesInput {
  documentId: ID;
  statementEndDate: ISODate;
  /** As printed on the statement. For a card, the amount owed as a positive number. */
  openingCents: number;
  endingCents: number;
}

/**
 * Balances keyed from the statement by the CPA: for a PDF that could not be read
 * (no Claude API key) or a CSV that carries no balances. The figures go to the
 * account period as entered. When lines are on file the foot check runs against
 * them, and nothing is adjusted if it fails.
 */
export async function saveManualBalances(store: Store, user: SessionUser, input: ManualBalancesInput): Promise<{ document: DocumentRow; message: string }> {
  const doc = await store.get("documents", input.documentId);
  if (!doc) throw new Error("That document could not be found.");
  if (!isStatementType(doc.doc_type) || !doc.account_id || !doc.period) throw new Error("Balances can only be entered for a statement that has an account and a month.");
  if (!DATE_RE.test(input.statementEndDate)) throw new Error("Enter the statement end date.");
  if (!Number.isInteger(input.openingCents) || !Number.isInteger(input.endingCents)) throw new Error("Enter both balances as amounts, to the cent.");
  const account = await store.get("accounts", doc.account_id);
  const entity = await store.get("entities", doc.entity_id);
  if (!account || !entity || account.entity_id !== entity.id) throw new Error("That statement's account could not be found.");
  if (account.is_excluded || entity.is_excluded) throw new Error("This account is excluded from the close, so no balances are kept for it.");

  const scope = { account, entity, period: doc.period };
  const label = `${accountLabel(entity, account)}, ${periodLabel(doc.period)}`;
  let dates: ReturnType<typeof checkStatementDates>;
  try {
    dates = checkStatementDates(scope, [], null, input.statementEndDate);
  } catch (err) {
    if (err instanceof IngestError) throw new Error(`The statement end date ${formatDate(input.statementEndDate, { year: true })} is not in the statement month for ${label}.`);
    throw err;
  }
  const existing = await store.find("account_periods", { account_id: account.id, period: doc.period });
  if (existing?.recon_status === "verified") throw new Error(`${label} is reconciled and verified. Its balances cannot be changed.`);
  if (existing?.statement_document_id && existing.statement_document_id !== doc.id) {
    const other = await store.get("documents", existing.statement_document_id);
    throw new Error(`Another statement is on file for ${label}${other ? ` ("${other.file_name}")` : ""}. Balances are kept with that statement.`);
  }

  // Card balances are stored as negative when money is owed.
  const sign = account.account_type === "credit_card" ? -1 : 1;
  const opening = sign * input.openingCents || 0;
  const ending = sign * input.endingCents || 0;
  const lines = await store.list("statement_lines", { where: { account_id: account.id, period: doc.period }, orderBy: "line_no" });
  const foot = footCheck(opening, ending, lines.map((l) => l.amount_cents));
  const today = nowIso().slice(0, 10);

  // Notes about balances are replaced by the outcome of this entry. Other notes stay.
  const ambiguities = (doc.parse_summary?.ambiguities ?? []).filter(
    (a) => !/does not foot|foot check could not run|could not read the opening or ending balance|entered by hand/i.test(a.note),
  );
  if (lines.length === 0) {
    ambiguities.push({
      line_no: null,
      note: `Balances entered by hand by ${user.name} on ${formatDate(today, { year: true })}. No statement lines are on file, so nothing was footed and the tie-out cannot run until the bank's CSV is uploaded.`,
    });
  } else if (!foot.balances_foot) {
    ambiguities.unshift({
      line_no: null,
      note: `The statement does not foot. Opening ${formatUsd(opening)} plus ${plural(lines.length, "line")} (${formatUsd(foot.sum_cents)}) gives ${formatUsd(foot.expected_ending_cents)}, but the ending balance entered is ${formatUsd(ending)}: a variance of ${formatUsd(foot.foot_variance_cents)}. Nothing was adjusted.`,
    });
  }
  const summary: ParseSummary = {
    ...(doc.parse_summary ?? {}),
    line_count: lines.length,
    opening_balance_cents: opening,
    ending_balance_cents: ending,
    statement_end_date: input.statementEndDate,
    ambiguities,
    parser: lines.length > 0 ? (doc.parse_summary?.parser ?? "manual") : "manual",
  };
  if (lines.length > 0) {
    summary.balances_foot = foot.balances_foot === true;
    summary.foot_variance_cents = foot.foot_variance_cents ?? 0;
  } else {
    delete summary.balances_foot;
    delete summary.foot_variance_cents;
  }
  const status: ParseStatus = lines.length > 0 && foot.balances_foot === true && ambiguities.length === 0 ? "parsed" : "needs_review";

  const ap = await ensureAccountPeriod(store, account, entity, doc.period);
  await store.remove("reconciliation_matches", { account_period_id: ap.id });
  await store.update("account_periods", ap.id, {
    statement_document_id: doc.id,
    statement_start_date: ap.statement_start_date ?? dates.start,
    statement_end_date: input.statementEndDate,
    opening_balance_cents: opening,
    ending_balance_cents: ending,
    tieout_run_at: null,
    unexplained_cents: null,
    updated_at: nowIso(),
  });
  const updated = await store.update("documents", doc.id, { parse_status: status, parse_summary: summary, parse_error: null });
  const footText = lines.length === 0 ? "No lines on file to foot." : foot.balances_foot ? "It foots." : `It does not foot: variance ${formatUsd(foot.foot_variance_cents)}.`;
  const message = `Saved balances for ${label}: opening ${formatUsd(opening)}, ending ${formatUsd(ending)}, statement ending ${formatDate(input.statementEndDate, { year: true })}. ${footText}`;
  await audit(store, user, {
    action: "document.manual_balances",
    subject_type: "document",
    subject_id: doc.id,
    client_id: doc.client_id,
    entity_id: doc.entity_id,
    summary: `"${doc.file_name}": ${message}`,
    detail: {
      account_period_id: ap.id,
      opening_balance_cents: opening,
      ending_balance_cents: ending,
      statement_end_date: input.statementEndDate,
      line_count: lines.length,
      balances_foot: lines.length > 0 ? foot.balances_foot : null,
      foot_variance_cents: lines.length > 0 ? foot.foot_variance_cents : null,
    },
  });
  await refreshCloseStatus(store, entity.id, doc.period);
  return { document: updated, message };
}

/**
 * The CPA has checked the flagged items against the source. Not available for a
 * statement that does not foot or has no balances: that is fixed at the source,
 * never signed away.
 */
export async function markDocumentReviewed(store: Store, user: SessionUser, documentId: ID): Promise<{ document: DocumentRow; message: string }> {
  const doc = await store.get("documents", documentId);
  if (!doc) throw new Error("That document could not be found.");
  if (doc.parse_status !== "needs_review") throw new Error("This document is not waiting for review.");
  if (isStatementType(doc.doc_type) && doc.parse_summary?.balances_foot !== true) {
    throw new Error(
      doc.parse_summary?.balances_foot === false
        ? "This statement does not foot. Fix it at the source (upload the corrected file or the right balances): a variance is never signed away."
        : "This statement has no balances to foot against. Enter the balances from the statement first.",
    );
  }
  const updated = await store.update("documents", doc.id, { parse_status: "parsed" });
  const count = doc.parse_summary?.ambiguities?.length ?? 0;
  await audit(store, user, {
    action: "document.review",
    subject_type: "document",
    subject_id: doc.id,
    client_id: doc.client_id,
    entity_id: doc.entity_id,
    summary: `Marked "${doc.file_name}" as reviewed (${plural(count, "flagged item")} checked against the source)`,
    detail: { flagged: count },
  });
  if (doc.period) await refreshCloseStatus(store, doc.entity_id, doc.period);
  return { document: updated, message: `Marked as reviewed. The ${plural(count, "note")} stay on the document.` };
}
