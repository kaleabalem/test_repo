/**
 * The whole monthly loop, driven through the service layer against the local
 * Supabase stack: real Postgres with RLS, check constraints, foreign keys and
 * unique indexes, as a signed-in principal, starting from a brand-new client.
 *
 * Run: npm run check:loop
 *
 * Local stack only. Every run creates its own client ("Loop Check <tag>") and
 * leaves the data in place, so it can be browsed in the app afterwards and a
 * rerun never collides with an earlier one. Nothing else in the database is
 * touched: no reset, no deletes of other users or other clients' rows.
 */
import { execSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { createClient as createSupabaseClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { SessionUser } from "@/lib/auth";
import type { Store } from "@/lib/db";
import { SupabaseStore } from "@/lib/db/supabase-store";
import type { Account, AccountPeriod, AppSettings, Client, Entity, HoldItem, OpenQuestion, QboActionBatch } from "@/lib/db/types";

// ---------------------------------------------------------------- request-bound helpers
//
// Server actions and page loaders get their user, store and scope from the
// request. Here they get the signed-in test user, the RLS store and this run's
// client and month.

const holder = vi.hoisted(() => ({
  store: null as unknown,
  user: null as unknown,
  clientId: null as string | null,
  period: "2026-11",
  /** What the stand-in for the Anthropic SDK returns for one request. */
  claude: null as null | ((request: unknown) => unknown),
  claudeCalls: 0,
}));

vi.mock("@/lib/action", () => ({
  runAction: async (fn: (ctx: { user: unknown; store: unknown }) => Promise<{ message?: string; data?: unknown } | void>) => {
    try {
      const res = await fn({ user: holder.user, store: holder.store });
      return { ok: true, message: res?.message, data: res?.data };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Something went wrong." };
    }
  },
}));

vi.mock("@/lib/db", async (original) => ({
  ...(await original<typeof import("@/lib/db")>()),
  db: async () => holder.store,
  serviceDb: async () => holder.store,
}));

vi.mock("@/lib/scope", async (original) => ({
  ...(await original<typeof import("@/lib/scope")>()),
  getScope: async () => ({ clientId: holder.clientId, period: holder.period }),
}));

// No request leaves this machine for Claude. The SDK is replaced by a stand-in
// that answers from `holder.claude`, so the job and usage tables are written on
// real Postgres by the real service code.
vi.mock("@anthropic-ai/sdk", async (original) => {
  const real = await original<typeof import("@anthropic-ai/sdk")>();
  class FakeAnthropic {
    beta = {
      messages: {
        stream: (request: unknown) => ({
          finalMessage: async () => {
            holder.claudeCalls += 1;
            if (!holder.claude) throw new Error("The Claude stand-in was called without a scripted reply.");
            return holder.claude(request);
          },
        }),
      },
    };
  }
  Object.assign(FakeAnthropic, {
    RateLimitError: real.default.RateLimitError,
    AuthenticationError: real.default.AuthenticationError,
    PermissionDeniedError: real.default.PermissionDeniedError,
    APIConnectionError: real.default.APIConnectionError,
    APIError: real.default.APIError,
  });
  return { ...real, default: FakeAnthropic };
});

import ExcelJS from "exceljs";

import { createMilestoneAction, removeMilestoneAction, sendDigestAction, updateMilestoneAction } from "@/app/(app)/calendar/actions";
import { buildMatrix, trackedFrom } from "@/app/(app)/close/model";
import { acknowledgeAlertAction, checkDriftAction, resolveAlertAction, runAllReadyAction, runTieoutAction, updateTieoutInputsAction } from "@/app/(app)/tieout/actions";
import { loadTieoutData } from "@/app/(app)/tieout/data";
import { loadCloseSnapshot } from "@/lib/close-data";
import { loadWorkspace } from "@/lib/data";
import { NUMBER_HEADER, RESPONSE_HEADER, SHEET_NAME } from "@/lib/engine/open-items";
import { readWorkbook } from "@/lib/excel";
import { todayISO } from "@/lib/format";
import { IngestError } from "@/lib/ingest/errors";
import { ingestUpload, saveManualBalances } from "@/lib/ingest/pipeline";
import { levelPayment } from "@/lib/engine/music";
import { RUN_REPORT_FOOTER, RUN_REPORT_HEADER, signedDecimal } from "@/lib/engine/chrome";
import { applyRunReport, approveBatch, createBatches, discardDraftBatch, setReconStatus, startBatch, verifyBatch } from "@/lib/services/batches";
import { retryJob, startClassifyJob, stepClassifyJob } from "@/lib/services/classify";
import { ensureAccountPeriod, refreshCloseStatus } from "@/lib/services/close";
import { createManualAdjustment, decideAdjustment, markAdjustmentPosted } from "@/lib/services/adjustments";
import { collectBlockers, digestPeriod, previewDigest, scheduledDigestSentOn, sendDigest } from "@/lib/services/digest";
import { loadDraftInputs, saveDraft } from "@/lib/services/drafts";
import { checkDrift, registerSnapshotPath } from "@/lib/services/drift";
import { approveHold, approveHoldGroup, approveLane, dismissHold, loadHoldQueue, reopenHold, routeHolds } from "@/lib/services/holds";
import {
  answerManually,
  closeQuestion,
  exportOpenItems,
  importAnswers,
  loadClientOpenItems,
  markExportSent,
  previewImport,
  sendOpenItems,
  supersedeQuestion,
  updateQuestionText,
} from "@/lib/services/open-items";
import { getOrCreatePackage, loadPackageData, loadPackagesOverview, packagePdf, regenerateCommentary, sendPackage, updatePackage } from "@/lib/services/packages";
import { createQuestion } from "@/lib/services/questions";
import * as registry from "@/lib/services/registry";
import { loadEntityRules, loadRuleHistory } from "@/lib/services/rules";
import { runAccountTieout } from "@/lib/services/tieout";
import {
  addManualPair,
  createLoan,
  createWithholding,
  decideIntercompanyPair,
  loadDepositOptions,
  matchSettlementDeposit,
  proposeAdvanceReclass,
  proposeLoanCorrection,
  reopenSettlementVariance,
  resolveSettlementVariance,
  saveSettlement,
  scanIntercompany,
  setCertificateStatus,
  storeSettlementDocument,
  unmatchSettlement,
  updateWithholdingNotes,
  validateLoanPayment,
} from "@/lib/services/touring";

// ---------------------------------------------------------------- local stack

/** Connection details of the local stack, from the environment or from `supabase status`. */
function localEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["API_URL", "PUBLISHABLE_KEY", "SECRET_KEY"]) {
    if (process.env[key]) env[key] = process.env[key]!;
  }
  if (Object.keys(env).length === 3) return env;
  const out = execSync("npx supabase status -o env", {
    encoding: "utf8",
    env: { ...process.env, DO_NOT_TRACK: "1" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  for (const line of out.split("\n")) {
    const m = /^([A-Z_0-9]+)="?(.*?)"?$/.exec(line.trim());
    if (m && !env[m[1]]) env[m[1]] = m[2];
  }
  return env;
}

const LOCAL_URL = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;
const EMAIL = "loop-check@zema.example";
const FULL_NAME = "Loop Check CPA";
// A second user of this check, to see what the database allows a staff member.
const STAFF_EMAIL = "loop-check-staff@zema.example";
const STAFF_NAME = "Loop Check Staff";
// A fixed password for a user that only ever exists on the local stack.
const PASSWORD = "Loop-check-local-only-A1!";
const PERIOD = "2026-11";

// ---------------------------------------------------------------- bookkeeping

type Op = "insert" | "update" | "remove";
/** Every table the loop wrote through the store, and how. */
const written = new Map<string, Set<Op>>();

/** The RLS store, with every write noted by table. Reads pass straight through. */
function tracked(inner: Store): Store {
  return new Proxy(inner, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof value !== "function") return value;
      if (prop === "insert" || prop === "update" || prop === "remove") {
        return (table: string, ...rest: unknown[]) => {
          if (!written.has(table)) written.set(table, new Set());
          written.get(table)!.add(prop);
          return (value as (...a: unknown[]) => unknown).call(target, table, ...rest);
        };
      }
      return (value as (...a: unknown[]) => unknown).bind(target);
    },
  });
}

const sample = (name: string) => new Uint8Array(readFileSync(path.join(process.cwd(), "samples", name)));
const enc = (text: string) => new TextEncoder().encode(text);
const sampleText = (name: string) => readFileSync(path.join(process.cwd(), "samples", name), "utf8");

/** Five random capital letters: unique enough per run, and never a digit run. */
function letters(n: number): string {
  return [...randomBytes(n)].map((b) => String.fromCharCode(65 + (b % 26))).join("");
}

/** A tiny, valid PNG header followed by a marker, so each screenshot has its own hash. */
function pngBytes(marker: string): Uint8Array {
  const head = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const tail = enc(marker);
  const out = new Uint8Array(head.length + tail.length);
  out.set(head);
  out.set(tail, head.length);
  return out;
}

/** The data of a server action that went through. A refused action fails the step with its own message. */
function done<T>(result: { ok: true; message?: string; data?: T } | { ok: false; error: string }): T {
  if (!result.ok) throw new Error(`The action was refused: ${result.error}`);
  return result.data as T;
}

async function rejects(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
  throw new Error("Expected this call to be refused, and it went through.");
}

// ---------------------------------------------------------------- shared state

let admin: SupabaseClient;
let userClient: SupabaseClient;
let store: Store;
/** The same RLS store without the bookkeeping, for writes the database is expected to refuse. */
let raw: Store;
let user: SessionUser;
const runStartedAt = new Date().toISOString();
const tag = letters(5);

const S = {} as {
  client: Client;
  music: Entity;
  touring: Entity;
  excluded: Entity;
  checking: Account;
  savings: Account;
  tour: Account;
  excludedAccount: Account;
  checkingAp: AccountPeriod;
  tourAp: AccountPeriod;
  clientQuestion: OpenQuestion;
  internalQuestion: OpenQuestion;
  batches: QboActionBatch[];
};

const checkingHolds = () => store.list("hold_items", { where: { account_id: S.checking.id, period: PERIOD } });

/** Holds whose bank text contains `text`, in statement order. */
function pick(holds: HoldItem[], text: string): HoldItem[] {
  const found = holds.filter((h) => h.bank_description.includes(text)).sort((a, b) => a.txn_date.localeCompare(b.txn_date) || a.id.localeCompare(b.id));
  if (found.length === 0) throw new Error(`No hold for "${text}". The sample statement or the tie-out changed.`);
  return found;
}

const JUDGMENT = { kind: "cpa_judgment" as const, note: "Recurring vendor, reviewed against prior months" };
const NO_BASIS = { kind: "" as const, note: "" };

/** A run report in the format Claude for Chrome pastes back. */
function runReport(batch: QboActionBatch, over: { lines_done?: number; sum_cents?: number } = {}): string {
  const rows = Array.from({ length: batch.control_count }, (_, i) => `${i + 1} | done`);
  return [
    RUN_REPORT_HEADER,
    `batch: ${batch.id}`,
    `lines_done: ${over.lines_done ?? batch.control_count}`,
    `sum_done: ${signedDecimal(over.sum_cents ?? batch.control_sum_cents)}`,
    ...rows,
    RUN_REPORT_FOOTER,
  ].join("\n");
}

const usd = (cents: number) => (Math.abs(cents) / 100).toFixed(2);
const qboUsd = (cents: number) => {
  const text = (Math.abs(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const signed = cents < 0 ? `-${text}` : text;
  return signed.includes(",") ? `"${signed}"` : signed;
};

/** The small Tour Checking month: every bank line is in QBO on the same date, so the tie-out is fully explained. */
const LOAN = { principal: 2_400_000, bps: 600, term: 24, first: "2026-11-15" };
const LOAN_PAYMENT = levelPayment(LOAN.principal, LOAN.bps, LOAN.term);
const TOUR_OPENING = 1_200_000;
const TOUR_LINES = [
  { date: "11/03/2026", text: "DEPOSIT RED ROCKS SETTLEMENT LIVE NATION", cents: 1_825_000, type: "Deposit", name: "Live Nation", memo: "RED ROCKS | SETTLEMENT | Live Nation | Show settlement", split: "Touring Income" },
  { date: "11/10/2026", text: "DEPOSIT FILLMORE SETTLEMENT AEG PRESENTS", cents: 940_000, type: "Deposit", name: "AEG Presents", memo: "FILLMORE | SETTLEMENT | AEG Presents | Show settlement", split: "Touring Income" },
  { date: "11/15/2026", text: "ACH DEBIT HARBOR EQUIPMENT FINANCE LOAN PMT", cents: -LOAN_PAYMENT, type: "Expense", name: "Harbor Equipment Finance", memo: "GENERAL | LOAN | Harbor Equipment Finance | November payment", split: "Equipment Loan Payable" },
  { date: "11/20/2026", text: "WIRE IN BLUE HERON RECORDS TOUR SUPPORT ADVANCE", cents: 2_000_000, type: "Deposit", name: "Blue Heron Records", memo: "GENERAL | LABEL | Blue Heron Records | Tour support advance", split: "Touring Income" },
  { date: "11/24/2026", text: "ONLINE TRANSFER FROM CHK ...4471 VANCE MUSIC", cents: 240_000, type: "Transfer", name: "", memo: "GENERAL | TRANSFER | MV Music | Tour float", split: "Owner Contributions" },
  { date: "11/27/2026", text: "SHELL OIL DENVER CO", cents: -8_640, type: "Expense", name: "Shell", memo: "FALL TOUR | FUEL | Shell | Van fuel", split: "Ground Transportation" },
];
const TOUR_ENDING = TOUR_OPENING + TOUR_LINES.reduce((s, l) => s + l.cents, 0);

/** A charge on the bank's first copy of the Tour Checking statement, taken back on the reissued one. */
const TOUR_SERVICE_CHARGE = { date: "11/28/2026", text: "MONTHLY SERVICE CHARGE", cents: -2_500 };

function tourStatementCsv(extra: { date: string; text: string; cents: number }[] = []): string {
  let balance = TOUR_OPENING;
  const rows = [...TOUR_LINES, ...extra].map((l) => {
    balance += l.cents;
    return `${l.date},${l.text},,${l.cents < 0 ? usd(l.cents) : ""},${l.cents > 0 ? usd(l.cents) : ""},${usd(balance)}`;
  });
  return [
    "First Harbor Bank",
    "Account,Tour Checking ...1476",
    "Statement Period,11/01/2026 to 11/30/2026",
    `Beginning Balance,${usd(TOUR_OPENING)}`,
    `Ending Balance,${usd(balance)}`,
    "",
    "Date,Description,Check Number,Debit,Credit,Balance",
    ...rows,
    "",
  ].join("\n");
}

/** The fuel purchase entered a second time in QBO. It is on the first export only: the entry was deleted in QBO afterwards. */
const TOUR_DOUBLE_ENTRY = { ...TOUR_LINES[5], memo: "FALL TOUR | FUEL | Shell | Van fuel entered twice" };

function tourRegisterCsv(extra: (typeof TOUR_LINES)[number][] = []): string {
  let balance = TOUR_OPENING;
  const rows = [...TOUR_LINES, ...extra].map((l) => {
    balance += l.cents;
    return `,${l.date},${l.type},,${l.name},${l.memo} || ${l.text},${l.split},C,${qboUsd(l.cents)},${qboUsd(balance)}`;
  });
  return [
    "Vance Touring LLC",
    "Transaction Detail by Account",
    '"November 1-30, 2026"',
    "",
    ",Date,Transaction Type,Num,Name,Memo/Description,Split,Clr,Amount,Balance",
    "Tour Checking (1476),,,,,,,,,",
    `"   Beginning Balance",,,,,,,,,${qboUsd(TOUR_OPENING)}`,
    ...rows,
    `Total for Tour Checking (1476),,,,,,,,${qboUsd(balance - TOUR_OPENING)},`,
    "",
    '"Monday, Dec 21, 2026 09:00:00 AM GMT-5 - Cash Basis"',
    "",
  ].join("\n");
}

/** The sample reports, renamed for the touring entity. */
const forTouring = (name: string) => sampleText(name).replaceAll("Vance Music LLC", "Vance Touring LLC");
const touringAccountList = () =>
  forTouring(ACCOUNT_LIST).replace(
    "1330,Operating Checking (4471),Bank,",
    "1325,Equipment Loan Payable,Long Term Liabilities,\n1330,Tour Checking (1476),Bank,",
  );

const STATEMENT = "Vance-Music-LLC_Operating-Checking-4471_2026-11_bank-statement.csv";
const REGISTER = "Vance-Music-LLC_Operating-Checking-4471_2026-11_qbo-transaction-detail.csv";
const PNL = "Vance-Music-LLC_2026-11_qbo-profit-and-loss.csv";
const BALANCE_SHEET = "Vance-Music-LLC_2026-11_qbo-balance-sheet.csv";
const ACCOUNT_LIST = "Vance-Music-LLC_qbo-account-list.csv";

const entityInput = (over: Partial<registry.EntityInput>): registry.EntityInput => ({
  name: "",
  short_name: "",
  entity_type: "operating_llc",
  qbo_company_name: "",
  qbo_subscription: "plus",
  accounting_basis: "cash",
  ein_last4: "",
  is_excluded: false,
  exclusion_reason: "",
  recon_due_days: "10",
  package_due_day: "20",
  blank_vendor_on_feed: true,
  structured_memo: true,
  stop_threshold: "25000",
  auto_lane_under: "500",
  personal_card_by_merchant: true,
  batch_size: "8",
  posting_notes: "",
  ...over,
});

const accountInput = (over: Partial<registry.AccountInput>): registry.AccountInput => ({
  name: "",
  institution: "First Harbor Bank",
  account_type: "checking",
  currency: "USD",
  account_mask: "",
  qbo_account_name: "",
  statement_close_day: "30",
  is_excluded: false,
  exclusion_reason: "",
  feed_status: "ok",
  feed_error_code: "",
  is_active: true,
  ...over,
});

async function upload(
  entity: Entity,
  account: Account | null,
  docType: Parameters<typeof ingestUpload>[2]["docType"],
  fileName: string,
  bytes: Uint8Array,
  extra: Partial<Parameters<typeof ingestUpload>[2]> = {},
) {
  return ingestUpload(store, user, {
    clientId: S.client.id,
    entityId: entity.id,
    accountId: account?.id ?? null,
    period: PERIOD,
    docType,
    fileName,
    mimeType: fileName.endsWith(".pdf") ? "application/pdf" : "text/csv",
    bytes,
    ...extra,
  });
}

// ---------------------------------------------------------------- checks with the service role

type Row = Record<string, unknown> & { id: string };

/** Tables whose every row belongs to exactly one entity. */
const ENTITY_TABLES = [
  "account_periods",
  "accounts",
  "calendar_events",
  "change_logs",
  "close_periods",
  "coa_accounts",
  "documents",
  "draft_snapshot_lines",
  "draft_snapshots",
  "hold_items",
  "hygiene_alerts",
  "jobs",
  "llm_usage",
  "loan_schedules",
  "open_questions",
  "proposed_adjustments",
  "qbo_action_batches",
  "qbo_transactions",
  "reconciliation_matches",
  "report_lines",
  "show_settlements",
  "standing_rules",
  "statement_lines",
  "withholding_items",
] as const;
/** Tables keyed by client, with no entity or an optional one. */
const CLIENT_TABLES = ["email_logs", "financial_packages", "question_exports"] as const;
/** Every table the application writes. `users` is filled by the sign-up trigger and `allowed_emails` by the owner. */
const APP_TABLES = [
  ...ENTITY_TABLES,
  ...CLIENT_TABLES,
  "app_settings",
  "audit_logs",
  "clients",
  "entities",
  "intercompany_pairs",
  "loan_payments",
  "qbo_action_items",
];

/** Rows of one table read with the service role, a page at a time. */
async function allRows(table: string, column: string, values: string[]): Promise<Row[]> {
  const out: Row[] = [];
  for (let from = 0; ; from += 1000) {
    const page = await admin.from(table).select("*").in(column, values).order("id").range(from, from + 999);
    if (page.error) throw new Error(`Could not read ${table}: ${page.error.message}`);
    out.push(...(page.data as Row[]));
    if (page.data.length < 1000) return out;
  }
}

/** Audit and email log rows of this run as first seen, by id. Logs are append-only, so a row never reads differently later. */
const seenLogs = { audit_logs: new Map<string, string>(), email_logs: new Map<string, string>() };

async function logsUnchanged(): Promise<void> {
  for (const table of ["audit_logs", "email_logs"] as const) {
    const [who, when] = table === "audit_logs" ? ["actor", "created_at"] : ["approved_by", "sent_at"];
    const rows = (await allRows(table, who, [FULL_NAME])).filter((r) => Date.parse(String(r[when])) >= Date.parse(runStartedAt) - 5_000);
    const now = new Map(rows.map((r) => [r.id, JSON.stringify(r)]));
    for (const [id, was] of seenLogs[table]) expect(now.get(id), `${table} row ${id} was changed or removed`).toBe(was);
    for (const [id, text] of now) if (!seenLogs[table].has(id)) seenLogs[table].set(id, text);
  }
}

/**
 * Put the digest address of the shared practice settings back as it was found.
 * Left alone when somebody else changed it in the meantime.
 */
async function restoreSettings(before: AppSettings, mine: string[]): Promise<void> {
  const now = await admin.from("app_settings").select("digest_email").eq("id", before.id).maybeSingle();
  if (now.error || !now.data || !mine.includes(now.data.digest_email)) return;
  const back = await admin.from("app_settings").update({ digest_email: before.digest_email, digest_frequency: before.digest_frequency }).eq("id", before.id);
  if (back.error) throw new Error(`Could not restore the practice settings: ${back.error.message}`);
}

/** The exported workbook with the client's answers typed into the Client Response column. */
async function answerWorkbook(bytes: Uint8Array, answers: Map<number, string>): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  const ws = wb.getWorksheet(SHEET_NAME);
  if (!ws) throw new Error(`The export has no "${SHEET_NAME}" sheet.`);
  let header = 0;
  let noCol = 0;
  let responseCol = 0;
  for (let r = 1; r <= ws.rowCount && header === 0; r++) {
    for (let c = 1; c <= ws.columnCount; c++) {
      const text = String(ws.getRow(r).getCell(c).text ?? "").trim();
      if (text === NUMBER_HEADER) noCol = c;
      if (text === RESPONSE_HEADER) responseCol = c;
    }
    if (noCol > 0 && responseCol > 0) header = r;
    else noCol = responseCol = 0;
  }
  if (header === 0) throw new Error("The export has no header row.");
  let filled = 0;
  for (let r = header + 1; r <= ws.rowCount; r++) {
    const answer = answers.get(Number(String(ws.getRow(r).getCell(noCol).text ?? "").trim()));
    if (!answer) continue;
    ws.getRow(r).getCell(responseCol).value = answer;
    filled += 1;
  }
  if (filled !== answers.size) throw new Error("Not every answered item was found in the workbook.");
  return new Uint8Array((await wb.xlsx.writeBuffer()) as ArrayBuffer);
}

// ---------------------------------------------------------------- the loop

/**
 * Signs in as one of this check's own allowlisted users, creating the user on the first run on
 * this database. Nobody else's user is touched. Returns the client under RLS and the session
 * user exactly as the app reads it: through RLS, from public.users.
 */
async function signInAs(email: string, role: SessionUser["role"], fullName: string): Promise<{ client: SupabaseClient; user: SessionUser }> {
  const env = localEnv();
  const allow = await admin.from("allowed_emails").upsert({ email, role, full_name: fullName });
  if (allow.error) throw new Error(`Could not allowlist ${email}: ${allow.error.message}`);

  const client = createSupabaseClient(env.API_URL, env.PUBLISHABLE_KEY, { auth: { persistSession: false } });
  let signIn = await client.auth.signInWithPassword({ email, password: PASSWORD });
  if (signIn.error) {
    const created = await admin.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true });
    if (created.error) throw new Error(`Could not create ${email}: ${created.error.message}`);
    signIn = await client.auth.signInWithPassword({ email, password: PASSWORD });
  }
  if (signIn.error || !signIn.data.user) throw new Error(`Could not sign in as ${email}: ${signIn.error?.message}`);

  const profile = await client.from("users").select("id, email, full_name, role, is_active").eq("id", signIn.data.user.id).maybeSingle();
  if (profile.error || !profile.data) throw new Error(`${email} has no profile row. The allowlist trigger did not run.`);
  expect(profile.data.is_active).toBe(true);
  expect(profile.data.role).toBe(role);
  return { client, user: { id: profile.data.id, email: profile.data.email, name: profile.data.full_name || profile.data.email, role } };
}

describe("monthly loop on real Postgres", () => {
  beforeAll(async () => {
    const env = localEnv();
    if (!env.API_URL || !LOCAL_URL.test(env.API_URL)) {
      throw new Error("Refusing to run: this check is for the local Supabase stack only (npx supabase start).");
    }
    if (!env.PUBLISHABLE_KEY || !env.SECRET_KEY) throw new Error("The local stack did not report its keys. Is it running?");

    // No Claude key and no email provider: the deterministic paths and simulated email.
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
    vi.stubEnv("RESEND_API_KEY", "");

    admin = createSupabaseClient(env.API_URL, env.SECRET_KEY, { auth: { persistSession: false } });
    const principal = await signInAs(EMAIL, "principal", FULL_NAME);
    userClient = principal.client;
    user = principal.user;

    raw = new SupabaseStore(userClient);
    store = tracked(raw);
    holder.store = store;
    holder.user = user;
    holder.period = PERIOD;
  });

  afterAll(() => {
    const tables = [...written.keys()].sort();
    console.log(`\nClient for this run: ${S.client ? `${S.client.name} (${S.client.code})` : "not created"}`);
    console.log(`Tables written through the store (${tables.length}):`);
    for (const t of tables) console.log(`  ${t}: ${[...written.get(t)!].sort().join(", ")}`);
    vi.unstubAllEnvs();
  });

  it("1. registry: a new client, entities, accounts and posting rules", async () => {
    const created = await registry.createClient(store, user, {
      name: `Loop Check ${tag}`,
      code: `L${tag}`,
      kind: "touring_artist",
      music_modules_enabled: false,
      primary_contact_name: "Maya Vance",
      primary_contact_email: "maya@vance.example",
      manager_name: "Jordan Pike",
      manager_email: "jordan@northlight.example",
      bookkeeper_name: "",
      bookkeeper_email: "",
      notes: "Created by npm run check:loop.",
    } satisfies registry.ClientInput);
    S.client = created.client;
    holder.clientId = S.client.id;
    expect(S.client.code).toBe(`L${tag}`);
    expect(S.client.music_modules_enabled).toBe(false);

    // The same code again is refused by the service before the unique index has to.
    const dup = await rejects(() =>
      registry.createClient(store, user, {
        name: `Loop Check ${tag} again`,
        code: `L${tag}`,
        kind: "business",
        music_modules_enabled: false,
        primary_contact_name: "",
        primary_contact_email: "",
        manager_name: "",
        manager_email: "",
        bookkeeper_name: "",
        bookkeeper_email: "",
        notes: "",
      } satisfies registry.ClientInput),
    );
    expect(dup.message).toMatch(/code/i);

    // Music modules toggle on.
    const toggled = await registry.updateClient(store, user, S.client.id, {
      name: S.client.name,
      code: S.client.code,
      kind: S.client.kind,
      music_modules_enabled: true,
      primary_contact_name: "Maya Vance",
      primary_contact_email: "maya@vance.example",
      manager_name: "Jordan Pike",
      manager_email: "jordan@northlight.example",
      bookkeeper_name: "Sam Ortiz",
      bookkeeper_email: "sam@ledgerline.example",
      notes: "Created by npm run check:loop.",
    } satisfies registry.ClientInput);
    S.client = toggled.client;
    expect(S.client.music_modules_enabled).toBe(true);

    S.music = (
      await registry.createEntity(
        store,
        user,
        S.client.id,
        entityInput({ name: "Vance Music LLC", short_name: "MV Music", qbo_company_name: "Vance Music LLC", ein_last4: "4410" }),
      )
    ).entity;
    S.touring = (
      await registry.createEntity(
        store,
        user,
        S.client.id,
        entityInput({
          name: "Vance Touring LLC",
          short_name: "MV Touring",
          entity_type: "touring_llc",
          qbo_company_name: "Vance Touring LLC",
          ein_last4: "7302",
          auto_lane_under: "",
          batch_size: "5",
        }),
      )
    ).entity;
    S.excluded = (
      await registry.createEntity(
        store,
        user,
        S.client.id,
        entityInput({
          name: "Slow Tide Studio LLC",
          short_name: "Slow Tide",
          entity_type: "studio_llc",
          is_excluded: true,
          exclusion_reason: "Books kept by another firm.",
        }),
      )
    ).entity;
    expect(S.excluded.is_excluded).toBe(true);
    expect(S.music.posting_rules.stop_threshold_cents).toBe(2_500_000);
    expect(S.music.posting_rules.auto_lane_under_cents).toBe(50_000);
    expect(S.touring.posting_rules.auto_lane_under_cents).toBeNull();
    expect(S.music.ein_last4).toBe("4410");

    // A full EIN or account number never reaches the database.
    expect((await rejects(() => registry.createEntity(store, user, S.client.id, entityInput({ name: "Bad EIN LLC", short_name: "Bad", ein_last4: "123456789" })))).message).toMatch(/last 4/);

    S.checking = (
      await registry.createAccount(
        store,
        user,
        S.music.id,
        accountInput({ name: "Operating Checking", account_mask: "4471", qbo_account_name: "Operating Checking (4471)", statement_close_day: "30" }),
        PERIOD,
      )
    ).account;
    S.savings = (
      await registry.createAccount(
        store,
        user,
        S.music.id,
        accountInput({ name: "Reserve Savings", account_type: "savings", account_mask: "9902", qbo_account_name: "Reserve Savings (9902)", statement_close_day: "28", feed_status: "manual" }),
        PERIOD,
      )
    ).account;
    S.tour = (
      await registry.createAccount(
        store,
        user,
        S.touring.id,
        accountInput({ name: "Tour Checking", account_mask: "1476", qbo_account_name: "Tour Checking (1476)", statement_close_day: "31" }),
        PERIOD,
      )
    ).account;
    S.excludedAccount = (
      await registry.createAccount(
        store,
        user,
        S.excluded.id,
        accountInput({ name: "Studio Checking", account_mask: "3308", qbo_account_name: "Studio Checking (3308)" }),
        PERIOD,
      )
    ).account;
    expect(S.checking.account_mask).toBe("4471");
    expect(S.savings.statement_close_day).toBe(28);
    expect((await rejects(() => registry.createAccount(store, user, S.music.id, accountInput({ name: "Too Long", account_mask: "000123456789" }), PERIOD))).message).toMatch(/last 4/);

    // Posting rules and an account are edited after the fact.
    const edited = await registry.updateEntity(
      store,
      user,
      S.touring.id,
      entityInput({
        name: "Vance Touring LLC",
        short_name: "MV Touring",
        entity_type: "touring_llc",
        qbo_company_name: "Vance Touring LLC",
        ein_last4: "7302",
        auto_lane_under: "250",
        stop_threshold: "30000",
        batch_size: "6",
        posting_notes: "Tour float is replenished from MV Music.",
      }),
      PERIOD,
    );
    S.touring = edited.entity;
    expect(S.touring.posting_rules).toMatchObject({ auto_lane_under_cents: 25_000, stop_threshold_cents: 3_000_000, batch_size: 6 });
    const savings = await registry.updateAccount(
      store,
      user,
      S.savings.id,
      accountInput({ name: "Reserve Savings", account_type: "savings", account_mask: "9902", qbo_account_name: "Reserve Savings (9902)", statement_close_day: "30", feed_status: "manual" }),
      PERIOD,
    );
    S.savings = savings.account;
    expect(S.savings.statement_close_day).toBe(30);

    // Close facts exist for the included entities only.
    const closes = await store.list("close_periods", { where: { entity_id: [S.music.id, S.touring.id, S.excluded.id], period: PERIOD } });
    expect(closes.map((c) => c.entity_id).sort()).toEqual([S.music.id, S.touring.id].sort());
  });

  it("2. vault: sample uploads, refusals, a replacement, hand-keyed balances and a download", async () => {
    const list = await upload(S.music, null, "qbo_account_list", ACCOUNT_LIST, sample(ACCOUNT_LIST), { period: null });
    expect(list.outcome).toBe("parsed");
    const coa = await store.list("coa_accounts", { where: { entity_id: S.music.id } });
    expect(coa.length).toBeGreaterThan(30);

    const statement = await upload(S.music, S.checking, "bank_statement", STATEMENT, sample(STATEMENT));
    expect(statement.outcome).toBe("parsed");
    let lines = await store.list("statement_lines", { where: { account_id: S.checking.id, period: PERIOD } });
    expect(lines).toHaveLength(34);

    // The same file again is refused, for this entity.
    const dup = await rejects(() => upload(S.music, S.checking, "bank_statement", STATEMENT, sample(STATEMENT)));
    expect(dup).toBeInstanceOf(IngestError);
    expect((dup as IngestError).code).toBe("duplicate");

    // A statement that names another account is refused.
    const wrong = enc(`First Harbor Bank\nAccount,Operating Checking ...2290\n\n${sampleText(STATEMENT).split("\n").slice(2).join("\n")}`);
    const wrongAccount = await rejects(() => upload(S.music, S.checking, "bank_statement", "wrong-account.csv", wrong));
    expect(wrongAccount).toBeInstanceOf(IngestError);
    expect(wrongAccount.message).toMatch(/2290/);

    // A second statement for the month needs the CPA's confirmation, then replaces the first.
    const reissued = enc(`${sampleText(STATEMENT).trimEnd()}\n`.replace("First Harbor Bank", "First Harbor Bank, N.A."));
    const needsConfirm = await rejects(() => upload(S.music, S.checking, "bank_statement", "reissued-statement.csv", reissued));
    expect((needsConfirm as IngestError).code).toBe("statement_exists");
    const replaced = await upload(S.music, S.checking, "bank_statement", "reissued-statement.csv", reissued, { replace: true });
    expect(replaced.outcome).toBe("parsed");
    lines = await store.list("statement_lines", { where: { account_id: S.checking.id, period: PERIOD } });
    expect(lines).toHaveLength(34);
    expect(new Set(lines.map((l) => l.document_id))).toEqual(new Set([replaced.document.id]));

    const register = await upload(S.music, S.checking, "qbo_transaction_detail", REGISTER, sample(REGISTER));
    expect(register.outcome).toBe("parsed");
    const txns = await store.list("qbo_transactions", { where: { account_id: S.checking.id, period: PERIOD } });
    expect(txns).toHaveLength(18);
    expect(txns.filter((t) => t.is_voided)).toHaveLength(1);

    const pnl = await upload(S.music, null, "qbo_pnl", PNL, sample(PNL));
    const bs = await upload(S.music, null, "qbo_balance_sheet", BALANCE_SHEET, sample(BALANCE_SHEET));
    expect(pnl.outcome).toBe("parsed");
    expect(bs.outcome).toBe("parsed");
    const reportLines = await store.list("report_lines", { where: { entity_id: S.music.id, period: PERIOD } });
    expect(reportLines.some((l) => l.report === "pnl")).toBe(true);
    expect(reportLines.some((l) => l.report === "balance_sheet")).toBe(true);

    // A PDF statement without Claude is stored unread and its balances are keyed by hand.
    const pdf = enc(`%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Run (${tag}) >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`);
    const placeholder = await upload(S.music, S.savings, "bank_statement", "reserve-savings-2026-11.pdf", pdf);
    expect(placeholder.outcome).toBe("pending");
    expect(placeholder.balancesByHand).toBe(true);
    await saveManualBalances(store, user, {
      documentId: placeholder.document.id,
      statementEndDate: "2026-11-30",
      openingCents: 4_250_000,
      endingCents: 4_300_042,
    });
    const savingsAp = await store.find("account_periods", { account_id: S.savings.id, period: PERIOD });
    expect(savingsAp).toMatchObject({ opening_balance_cents: 4_250_000, ending_balance_cents: 4_300_042, statement_end_date: "2026-11-30" });

    // The bytes come back out of private storage exactly as they went in.
    const back = await store.getFile(replaced.document.storage_path);
    expect(back).not.toBeNull();
    expect(Buffer.from(back!).equals(Buffer.from(reissued))).toBe(true);
    const pdfBack = await store.getFile(placeholder.document.storage_path);
    expect(Buffer.from(pdfBack!).equals(Buffer.from(pdf))).toBe(true);

    // An excluded entity's upload is stored and never worked.
    const parked = await upload(S.excluded, S.excludedAccount, "bank_statement", "studio-statement.csv", enc(sampleText(STATEMENT).replace("...4471", "...3308")));
    expect(parked.document.parse_status).toBe("not_applicable");
    expect(await store.list("statement_lines", { where: { entity_id: S.excluded.id } })).toHaveLength(0);
  });

  it("3. tie-out: matches, hygiene alerts and the account period, run twice", async () => {
    const ap = await ensureAccountPeriod(store, S.checking, S.music, PERIOD);
    expect(ap.ending_balance_cents).toBe(16_282_858);
    expect(ap.qbo_balance_cents).not.toBeNull();

    const first = await runAccountTieout(store, user, ap.id);
    const matches1 = await store.list("reconciliation_matches", { where: { account_period_id: ap.id } });
    const holds1 = await store.list("hold_items", { where: { account_id: S.checking.id, period: PERIOD } });
    const alerts1 = await store.list("hygiene_alerts", { where: { entity_id: S.music.id, period: PERIOD } });
    expect(matches1.length).toBeGreaterThan(0);
    expect(first.newHolds).toBe(holds1.length);
    expect(holds1.length).toBeGreaterThan(0);
    expect(alerts1.length).toBeGreaterThan(0);
    expect(first.accountPeriod.tieout_run_at).not.toBeNull();
    expect(first.accountPeriod.unexplained_cents).toBe(first.waterfall.unexplained_cents);

    // A second run replaces the derived rows and never doubles a hold.
    const second = await runAccountTieout(store, user, ap.id);
    const matches2 = await store.list("reconciliation_matches", { where: { account_period_id: ap.id } });
    const holds2 = await store.list("hold_items", { where: { account_id: S.checking.id, period: PERIOD } });
    const alerts2 = await store.list("hygiene_alerts", { where: { entity_id: S.music.id, period: PERIOD } });
    expect(second.newHolds).toBe(0);
    expect(matches2).toHaveLength(matches1.length);
    expect(holds2.map((h) => h.id).sort()).toEqual(holds1.map((h) => h.id).sort());
    expect(alerts2).toHaveLength(alerts1.length);
    expect(second.waterfall.unexplained_cents).toBe(first.waterfall.unexplained_cents);
    S.checkingAp = second.accountPeriod;

    await refreshCloseStatus(store, S.music.id, PERIOD);
    const close = await store.find("close_periods", { entity_id: S.music.id, period: PERIOD });
    expect(close).not.toBeNull();
  });

  it("4. hold queue: Claude review, approvals, a split, a standing rule, questions, dismiss and reopen, the pre-approved lane", async () => {
    // Without a key the review is refused, and the rules-based suggestions from the tie-out stand.
    expect((await rejects(() => startClassifyJob(store, user, S.checkingAp.id))).message).toMatch(/Claude is not configured/);
    let holds = await checkingHolds();
    expect(holds.every((h) => h.source === "rules" && h.status === "open")).toBe(true);
    for (const h of holds) {
      if (h.evidence_type === "payee_only") expect(h.confidence).not.toBe("high");
      if (h.evidence_type === "none") expect(h.confidence).toBe("low");
    }

    // With a key, the job runs against the SDK stand-in. It answers "high confidence" on the
    // merchant name alone for every line, which the guardrails (and the database) never accept.
    vi.stubEnv("ANTHROPIC_API_KEY", "local-stand-in-key");
    holder.claudeCalls = 0;
    let failNext = true;
    holder.claude = (request) => {
      const text = (request as { messages: { content: { text: string }[] }[] }).messages[0].content[0].text;
      const payload = JSON.parse(text.slice(text.indexOf("Lines:\n") + 7)) as { line_id: string; bank_text: string; screening: { suggested_account: string } }[];
      if (failNext) {
        failNext = false;
        // A reply cut off by the token limit: usage is still recorded and the job can resume.
        return { usage: { input_tokens: 900, output_tokens: 16_000 }, model: "claude-sonnet-5-5", stop_reason: "max_tokens", parsed_output: null };
      }
      return {
        usage: { input_tokens: 2_400, output_tokens: 600, cache_read_input_tokens: 1_800, cache_creation_input_tokens: 0 },
        model: "claude-sonnet-5-5",
        stop_reason: "end_turn",
        parsed_output: {
          results: payload.map((l) => ({
            line_id: l.line_id,
            qbo_account: l.bank_text.includes("COMCAST") ? "Utilities" : l.screening.suggested_account,
            event: "GENERAL",
            bucket: "REVIEW",
            payee: l.bank_text.split(" ")[0],
            detail: "Reviewed by the stand-in",
            confidence: "high",
            evidence_type: "payee_only",
            citation: null,
            hold_reason: null,
            draft_question: null,
            question_audience: null,
            question_category: null,
          })),
        },
      };
    };
    const job = await startClassifyJob(store, user, S.checkingAp.id);
    expect(job).toMatchObject({ kind: "categorize", status: "queued", total: holds.length, account_id: S.checking.id, period: PERIOD });
    let stepped = await stepClassifyJob(store, job.id, 20_000);
    // The first reply was truncated: the job keeps its place and is still running.
    expect(stepped.status).toBe("running");
    expect(stepped.attempts).toBe(1);
    expect(stepped.error).toMatch(/cut off/);
    for (let i = 0; i < 10 && stepped.status === "running"; i++) stepped = await stepClassifyJob(store, job.id, 20_000);
    expect(stepped.status).toBe("done");
    expect(stepped.done).toBe(holds.length);
    expect(stepped.cursor?.processed_ids?.length).toBe(holds.length);
    expect((await retryJob(store, job.id)).status).toBe("done");
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    holder.claude = null;

    const usage = await store.list("llm_usage", { where: { job_id: job.id } });
    expect(usage).toHaveLength(holder.claudeCalls);
    expect(usage.every((u) => u.task === "categorize" && u.client_id === S.client.id && u.entity_id === S.music.id && u.period === PERIOD)).toBe(true);
    expect(usage.some((u) => u.cache_read_tokens === 1_800 && u.cost_micros > 0)).toBe(true);

    holds = await checkingHolds();
    expect(holds.some((h) => h.source === "claude" && h.model === "claude-sonnet-5-5")).toBe(true);
    for (const h of holds) {
      if (h.evidence_type === "payee_only") expect(h.confidence).not.toBe("high");
      if (h.evidence_type === "none") expect(h.confidence).toBe("low");
    }

    // The queue as the page loads it.
    const queue = await loadHoldQueue(store, {
      entities: [S.music, S.touring],
      accounts: [S.checking, S.savings, S.tour],
      clientById: new Map([[S.client.id, S.client]]),
      period: PERIOD,
    });
    expect(queue.holds).toHaveLength(holds.length);

    // Approve one line. A payee-only suggestion needs the CPA's stated basis.
    const [comcast] = pick(holds, "COMCAST");
    const utilities = { category: "Utilities", event: "GENERAL", bucket: "UTILITIES", payee: "Comcast Business", detail: "Office internet {month}" };
    expect((await rejects(() => approveHold(store, user, { hold_id: comcast.id, classification: utilities, splits: null, basis: NO_BASIS, flags_confirmed: false, rule: null }))).message).toMatch(/basis/i);
    await approveHold(store, user, { hold_id: comcast.id, classification: utilities, splits: null, basis: JUDGMENT, flags_confirmed: false, rule: null });
    const approved = (await store.get("hold_items", comcast.id))!;
    expect(approved).toMatchObject({ status: "approved", decided_category: "Utilities", decided_by: user.name });
    expect(approved.decided_memo).toContain("GENERAL | UTILITIES | Comcast Business");
    expect(approved.decided_at).not.toBeNull();

    // Approve with a split. The rows have to add up to the line, to the cent.
    const [delta] = pick(holds, "DELTA AIR LINES");
    const travel = { category: "Airfare", event: "FALL TOUR", bucket: "TRAVEL", payee: "Delta Air Lines", detail: "ATL flight" };
    const short = [
      { category: "Airfare", amount_cents: 38_000, memo: "Fare" },
      { category: "Bank Fees", amount_cents: 3_000, memo: "Change fee" },
    ];
    expect((await rejects(() => approveHold(store, user, { hold_id: delta.id, classification: travel, splits: short, basis: JUDGMENT, flags_confirmed: false, rule: null }))).message).toMatch(/add up/);
    await approveHold(store, user, {
      hold_id: delta.id,
      classification: travel,
      splits: [short[0], { ...short[1], amount_cents: 3_267 }],
      basis: { kind: "document", note: "Delta receipt in the vault" },
      flags_confirmed: false,
      rule: null,
    });
    const split = (await store.get("hold_items", delta.id))!;
    expect(split.status).toBe("approved");
    expect(split.decided_splits).toHaveLength(2);
    expect(split.decided_splits!.reduce((s, r) => s + r.amount_cents, 0)).toBe(delta.amount_cents);

    // Save a standing rule from a hold. The twin charge picks the rule up and lands in the pre-approved lane.
    const [uber, uberTwin] = pick(holds, "UBER");
    const rides = { category: "Ground Transportation", event: "GENERAL", bucket: "TRAVEL", payee: "Uber", detail: "Ride" };
    const withRule = await approveHold(store, user, {
      hold_id: uber.id,
      classification: rides,
      splits: null,
      basis: JUDGMENT,
      flags_confirmed: false,
      rule: {
        name: "Uber rides",
        pattern: "UBER *TRIP",
        match_type: "contains",
        direction: "outflow",
        amount_min_cents: null,
        amount_max_cents: 20_000,
        this_account_only: false,
        pre_approved: true,
        detail_template: "Ride {date}",
        confirm_conflicts: true,
      },
    });
    expect(withRule.rule_id).not.toBeNull();
    const rule = (await store.get("standing_rules", withRule.rule_id!))!;
    expect(rule).toMatchObject({ entity_id: S.music.id, created_from_hold_id: uber.id, pre_approved: true, is_active: true, created_by: user.name, account_id: null });
    const twin = (await store.get("hold_items", uberTwin.id))!;
    expect(twin).toMatchObject({ status: "open", matched_rule_id: rule.id, evidence_type: "standing_rule", suggested_category: "Ground Transportation" });

    // Bulk approve the pre-approved lane. A line outside it is refused.
    expect((await rejects(() => approveLane(store, user, [pick(holds, "MONTHLY SERVICE FEE")[0].id]))).message).toMatch(/pre-approved lane/);
    const lane = await approveLane(store, user, [twin.id]);
    expect(lane.approved).toBe(1);
    expect((await store.get("hold_items", twin.id))!).toMatchObject({ status: "approved", decided_category: "Ground Transportation", decided_by: user.name });

    // A few more one-line approvals, so the runner has two batches to work with.
    const more: [string, { category: string; event: string; bucket: string; payee: string; detail: string }][] = [
      ["GOOGLE *WORKSPACE", { category: "Software & Subscriptions", event: "GENERAL", bucket: "SOFTWARE", payee: "Google Workspace", detail: "Seats {month}" }],
      ["MONTHLY SERVICE FEE", { category: "Bank Fees", event: "GENERAL", bucket: "BANK", payee: "First Harbor Bank", detail: "Service fee {month}" }],
      ["SQ *LOW TIDE", { category: "Meals", event: "GENERAL", bucket: "MEALS", payee: "Low Tide Coffee Roasters", detail: "Band meeting" }],
      ["DISTROKID", { category: "Streaming Income", event: "GENERAL", bucket: "STREAMING", payee: "DistroKid", detail: "Payout {month}" }],
      ["CHECK 1045", { category: "Contract Labor", event: "GENERAL", bucket: "SESSION", payee: "Halden Strings", detail: "String session" }],
    ];
    for (const [text, classification] of more) {
      await approveHold(store, user, { hold_id: pick(holds, text)[0].id, classification, splits: null, basis: { kind: "document", note: "Invoice or statement on file" }, flags_confirmed: true, rule: null });
    }

    // Unclassified / Hold can never be approved, and a flagged line needs the flags confirmed.
    const [wire] = pick(holds, "WIRE OUT");
    const production = { category: "Tour Production", event: "FALL TOUR", bucket: "PRODUCTION", payee: "Meridian Stagecraft", detail: "Stage build deposit" };
    expect((await rejects(() => approveHold(store, user, { hold_id: wire.id, classification: { ...production, category: "Unclassified / Hold" }, splits: null, basis: JUDGMENT, flags_confirmed: true, rule: null }))).message).toMatch(/never be approved/);
    expect((await rejects(() => approveHold(store, user, { hold_id: wire.id, classification: production, splits: null, basis: JUDGMENT, flags_confirmed: false, rule: null }))).message).toMatch(/guardrail flags/);

    // A group of repetitive charges goes to the client as one numbered question.
    const venmo = pick(holds, "VENMO PAYMENT");
    const sameGroup = new Set(venmo.map((h) => h.group_key)).size === 1 && Boolean(venmo[0].group_key);
    const asked = sameGroup ? venmo : venmo.slice(0, 1);
    const routed = await routeHolds(store, user, {
      hold_ids: asked.map((h) => h.id),
      audience: "client",
      question_text: "What were the Venmo payments to J Halvorsen in November for, and are they business or personal?",
      category: "personal_owner",
      internal_context: "Looks like the house sitter. Owner draw if personal.",
    });
    S.clientQuestion = routed.question;
    expect(S.clientQuestion).toMatchObject({ audience: "client", status: "draft", times_sent: 0, first_sent_at: null, client_id: S.client.id, entity_id: S.music.id });
    expect(S.clientQuestion.hold_item_ids.sort()).toEqual(asked.map((h) => h.id).sort());
    expect(S.clientQuestion.amount_cents).toBe(asked.reduce((s, h) => s + h.amount_cents, 0));
    for (const h of asked) expect((await store.get("hold_items", h.id))!.status).toBe("client_question");

    // A tax line goes to an internal note. It never leaves the app.
    const [irs] = pick(holds, "IRS USATAXPYMT");
    const internal = await routeHolds(store, user, {
      hold_ids: [irs.id],
      audience: "internal",
      question_text: "Is this the Q4 federal estimate for the LLC or the owner's personal estimate?",
      category: "tax_withholding",
      internal_context: null,
    });
    S.internalQuestion = internal.question;
    expect(S.internalQuestion).toMatchObject({ audience: "internal", status: "open", times_sent: 0, first_sent_at: null });
    expect(S.internalQuestion.question_no).toBe(S.clientQuestion.question_no + 1);
    expect((await store.get("hold_items", irs.id))!.status).toBe("internal_question");

    // Dismiss a line with a reason, then reopen it.
    const [interest] = pick(holds, "INTEREST PAYMENT");
    expect((await rejects(() => dismissHold(store, user, interest.id, " "))).message).toMatch(/why/i);
    await dismissHold(store, user, interest.id, "Already recorded by the bank feed in QBO.");
    expect((await store.get("hold_items", interest.id))!.status).toBe("dismissed");
    await reopenHold(store, user, interest.id);
    expect((await store.get("hold_items", interest.id))!).toMatchObject({ status: "open", decided_category: null, decided_by: null });

    // Reopen an approved line too: the decision is cleared, which the database requires for an open hold to stay clean.
    await reopenHold(store, user, split.id);
    const reopened = (await store.get("hold_items", split.id))!;
    expect(reopened).toMatchObject({ status: "open", decided_category: null, decided_splits: null });
    await approveHold(store, user, { hold_id: split.id, classification: travel, splits: null, basis: { kind: "document", note: "Delta receipt in the vault" }, flags_confirmed: false, rule: null });

    // The database itself refuses an approval without a decision, and high confidence on a payee name.
    const undecided = await rejects(() => raw.update("hold_items", interest.id, { status: "approved" }));
    expect(undecided.message).toMatch(/approved_needs_decision/);
    const high = await rejects(() => raw.update("hold_items", interest.id, { evidence_type: "payee_only", confidence: "high" }));
    expect(high.message).toMatch(/payee_only_never_high/);
    const none = await rejects(() => raw.update("hold_items", interest.id, { evidence_type: "none", confidence: "medium" }));
    expect(none.message).toMatch(/no_evidence_is_low/);
  });

  it("5. runner: batches from approved holds, approval, a refused report and a verified one", async () => {
    const before = await checkingHolds();
    const approvedIds = before.filter((h) => h.status === "approved").map((h) => h.id);
    expect(approvedIds.length).toBeGreaterThanOrEqual(8);

    let batches = await createBatches(store, user, S.checking.id, PERIOD);
    expect(batches.length).toBeGreaterThanOrEqual(1);
    expect(batches.reduce((s, b) => s + b.control_count, 0)).toBe(approvedIds.length);
    for (const b of batches) {
      expect(b).toMatchObject({ status: "draft", approved_by: null, approved_at: null, entity_id: S.music.id, account_id: S.checking.id, period: PERIOD });
      const items = await store.list("qbo_action_items", { where: { batch_id: b.id }, orderBy: "seq" });
      expect(items).toHaveLength(b.control_count);
      expect(items.reduce((s, i) => s + i.match_amount_cents, 0)).toBe(b.control_sum_cents);
      expect(items.map((i) => i.seq)).toEqual(items.map((_, i) => i + 1));
      // QBO convention for feed lines: the vendor is left blank.
      expect(items.every((i) => i.payee_blank === true && i.entity_id === S.music.id)).toBe(true);
    }
    expect((await checkingHolds()).filter((h) => h.status === "batched")).toHaveLength(approvedIds.length);

    // A draft can be thrown away: its lines go back to Approved. Then it is created again.
    const last = batches[batches.length - 1];
    await discardDraftBatch(store, user, last.id);
    expect(await store.get("qbo_action_batches", last.id)).toBeNull();
    expect(await store.list("qbo_action_items", { where: { batch_id: last.id } })).toHaveLength(0);
    expect((await checkingHolds()).filter((h) => h.status === "approved")).toHaveLength(last.control_count);
    const again = await createBatches(store, user, S.checking.id, PERIOD);
    batches = [...batches.slice(0, -1), ...again];
    expect(new Set(batches.map((b) => b.batch_no)).size).toBe(batches.length);

    // The database refuses a released batch with no approver on record.
    const noApprover = await rejects(() => raw.update("qbo_action_batches", batches[0].id, { status: "approved" }));
    expect(noApprover.message).toMatch(/batch_needs_approver/);

    for (const draft of batches) {
      // Nothing runs before the CPA approves.
      expect((await rejects(() => startBatch(store, user, draft.id))).message).toMatch(/Approve the batch/);
      const approved = await approveBatch(store, user, draft.id);
      expect(approved).toMatchObject({ status: "approved", approved_by: user.name });
      expect(approved.approved_at).not.toBeNull();
      const running = await startBatch(store, user, draft.id);
      expect(running.status).toBe("in_progress");
      expect(running.started_at).not.toBeNull();

      // A report whose totals do not agree with the control totals is recorded and never verifies the batch.
      const wrong = runReport(running, { lines_done: running.control_count - 1, sum_cents: running.control_sum_cents + 100 });
      const applied = await applyRunReport(store, user, draft.id, wrong);
      expect(applied.stored).toBe(true);
      expect(applied.verification.canVerify).toBe(false);
      expect((await rejects(() => verifyBatch(store, user, draft.id, { method: "report", reportText: wrong }))).message).toMatch(/does not agree/);
      expect((await store.get("qbo_action_batches", draft.id))!.status).toBe("in_progress");

      // A report for another batch is not recorded at all.
      const foreign = runReport({ ...running, id: "00000000-0000-4000-8000-000000000000" });
      expect((await applyRunReport(store, user, draft.id, foreign)).stored).toBe(false);

      // The matching report verifies it, with the screenshot kept in the vault.
      const good = runReport(running);
      expect((await applyRunReport(store, user, draft.id, good)).verification.canVerify).toBe(true);
      const verified = await verifyBatch(store, user, draft.id, {
        method: "report",
        reportText: good,
        note: "Spot checked three lines in QBO.",
        screenshot: { name: `batch-${running.batch_no}.png`, mimeType: "image/png", bytes: pngBytes(`batch ${running.batch_no} ${tag}`) },
      });
      expect(verified).toMatchObject({ status: "verified", verified_by: user.name });
      expect(verified.verified_at).not.toBeNull();
      expect(verified.verification_document_id).not.toBeNull();
      const shot = (await store.get("documents", verified.verification_document_id!))!;
      expect(shot).toMatchObject({ doc_type: "screenshot", entity_id: S.music.id, client_id: S.client.id });
      expect(await store.getFile(shot.storage_path)).not.toBeNull();
      const items = await store.list("qbo_action_items", { where: { batch_id: draft.id } });
      expect(items.every((i) => i.status === "done")).toBe(true);
    }
    S.batches = await store.list("qbo_action_batches", { where: { account_id: S.checking.id, period: PERIOD }, orderBy: "batch_no" });
    expect(S.batches.every((b) => b.status === "verified")).toBe(true);
    expect((await checkingHolds()).filter((h) => h.status === "posted")).toHaveLength(approvedIds.length);

    // A posted line is corrected with an adjustment, never by reopening it.
    expect((await rejects(() => reopenHold(store, user, approvedIds[0]))).message).toMatch(/already posted/);
  });

  it("6. reconciliation: Ready, In Progress, Verified at $0.00, and the refusals", async () => {
    // The checking account still has holds waiting on answers, so it is not ready.
    expect((await rejects(() => setReconStatus(store, user, S.checkingAp.id, "ready"))).message).toMatch(/not ready to reconcile/);

    // The touring entity's month: chart of accounts, statement, register and reports.
    expect((await upload(S.touring, null, "qbo_account_list", "Vance-Touring-LLC_qbo-account-list.csv", enc(touringAccountList()), { period: null })).outcome).toBe("parsed");
    // The bank's first copy of the statement carries a service charge that it later took back,
    // and the first QBO export has the fuel purchase entered twice.
    expect((await upload(S.touring, S.tour, "bank_statement", "tour-checking-first-copy.csv", enc(tourStatementCsv([TOUR_SERVICE_CHARGE])))).outcome).toBe("parsed");
    expect((await upload(S.touring, S.tour, "qbo_transaction_detail", "tour-checking-register-first-export.csv", enc(tourRegisterCsv([TOUR_DOUBLE_ENTRY])))).outcome).toBe("parsed");
    expect((await upload(S.touring, null, "qbo_pnl", "Vance-Touring-LLC_2026-11_qbo-profit-and-loss.csv", enc(forTouring(PNL)))).outcome).toBe("parsed");
    expect((await upload(S.touring, null, "qbo_balance_sheet", "Vance-Touring-LLC_2026-11_qbo-balance-sheet.csv", enc(forTouring(BALANCE_SHEET)))).outcome).toBe("parsed");

    // A tie-out on the first copy matches the six lines QBO has and holds the charge.
    const firstCopyAp = await ensureAccountPeriod(store, S.tour, S.touring, PERIOD);
    const firstCopyRun = await runAccountTieout(store, user, firstCopyAp.id);
    expect(firstCopyRun.counts.matched).toBe(TOUR_LINES.length);
    expect(firstCopyRun.newHolds).toBe(1);
    const firstCopyLines = await store.list("statement_lines", { where: { account_id: S.tour.id, period: PERIOD } });
    const charge = firstCopyLines.find((l) => l.description === TOUR_SERVICE_CHARGE.text)!;
    const chargeHold = (await store.find("hold_items", { statement_line_id: charge.id }))!;
    expect(chargeHold).toMatchObject({ status: "open", entity_id: S.touring.id, amount_cents: TOUR_SERVICE_CHARGE.cents });
    expect((await store.list("reconciliation_matches", { where: { account_period_id: firstCopyAp.id } })).length).toBeGreaterThan(0);

    // The second fuel entry is deleted in QBO and the register exported again: its row goes, the other six keep theirs.
    const firstExport = await store.list("qbo_transactions", { where: { account_id: S.tour.id, period: PERIOD } });
    expect(firstExport).toHaveLength(TOUR_LINES.length + 1);
    expect((await upload(S.touring, S.tour, "qbo_transaction_detail", "Vance-Touring-LLC_Tour-Checking-1476_2026-11_qbo-transaction-detail.csv", enc(tourRegisterCsv()))).outcome).toBe("parsed");
    const tourTxns = await store.list("qbo_transactions", { where: { account_id: S.tour.id, period: PERIOD } });
    expect(tourTxns).toHaveLength(TOUR_LINES.length);
    expect(tourTxns.some((t) => (t.memo ?? "").includes("entered twice"))).toBe(false);
    expect(tourTxns.every((t) => firstExport.some((f) => f.id === t.id))).toBe(true);

    // The reissued statement replaces it. The six lines in both files keep their rows; the charge
    // goes, with the hold nobody decided and the matches of the first run, and the tie-out is due again.
    const reissuedTour = await upload(S.touring, S.tour, "bank_statement", "Vance-Touring-LLC_Tour-Checking-1476_2026-11_bank-statement.csv", enc(tourStatementCsv()), { replace: true });
    expect(reissuedTour.outcome).toBe("parsed");
    const tourLines = await store.list("statement_lines", { where: { account_id: S.tour.id, period: PERIOD } });
    expect(tourLines.map((l) => l.id).sort()).toEqual(firstCopyLines.filter((l) => l.id !== charge.id).map((l) => l.id).sort());
    expect(new Set(tourLines.map((l) => l.document_id))).toEqual(new Set([reissuedTour.document.id]));
    expect(await store.get("hold_items", chargeHold.id)).toBeNull();
    expect(await store.list("hold_items", { where: { account_id: S.tour.id, period: PERIOD } })).toHaveLength(0);
    expect(await store.list("reconciliation_matches", { where: { account_period_id: firstCopyAp.id } })).toHaveLength(0);

    let ap = await ensureAccountPeriod(store, S.tour, S.touring, PERIOD);
    expect(ap).toMatchObject({ id: firstCopyAp.id, tieout_run_at: null, unexplained_cents: null });
    expect(ap).toMatchObject({ opening_balance_cents: TOUR_OPENING, ending_balance_cents: TOUR_ENDING, qbo_balance_cents: TOUR_ENDING });
    // Not before the tie-out has run.
    expect((await rejects(() => setReconStatus(store, user, ap.id, "ready"))).message).toMatch(/tie-out has not been run/);

    const run = await runAccountTieout(store, user, ap.id);
    expect(run.waterfall.unexplained_cents).toBe(0);
    expect(run.counts.matched).toBe(TOUR_LINES.length);
    expect(run.newHolds).toBe(0);

    expect((await rejects(() => setReconStatus(store, user, ap.id, "in_progress"))).message).toMatch(/Ready first/);
    ap = await setReconStatus(store, user, ap.id, "ready", { note: "Statement and register agree." });
    expect(ap.recon_status).toBe("ready");
    ap = await setReconStatus(store, user, ap.id, "in_progress");
    expect(ap.recon_status).toBe("in_progress");

    // A Difference other than $0.00 is recorded and the month stays In Progress.
    ap = await setReconStatus(store, user, ap.id, "verified", { difference_cents: 1_250, note: "QBO shows a difference." });
    expect(ap.recon_status).toBe("in_progress");
    expect(ap.recon_verified_at).toBeNull();
    // $0.00 with an adjustment entry is not a reconciliation.
    expect((await rejects(() => setReconStatus(store, user, ap.id, "verified", { difference_cents: 0, no_adjustment: false }))).message).toMatch(/no adjustment/);

    ap = await setReconStatus(store, user, ap.id, "verified", {
      difference_cents: 0,
      no_adjustment: true,
      note: "Reconciled through 11/30.",
      screenshot: { name: "tour-checking-reconcile.png", mimeType: "image/png", bytes: pngBytes(`reconcile ${tag}`) },
    });
    expect(ap).toMatchObject({ recon_status: "verified", recon_verified_by: user.name, unexplained_cents: 0 });
    expect(ap.recon_verified_at).not.toBeNull();
    expect(ap.recon_document_id).not.toBeNull();
    expect(ap.qbo_fingerprint).toBeTruthy();
    S.tourAp = ap;
    // The register as reconciled is kept next to the fingerprint, for the drift check.
    const snapshot = await store.getFile(registerSnapshotPath(S.touring.id, ap.id));
    expect(snapshot).not.toBeNull();
    expect(JSON.parse(Buffer.from(snapshot!).toString("utf8")).rows ?? JSON.parse(Buffer.from(snapshot!).toString("utf8"))).toBeTruthy();

    // Verified is final here, and its tie-out is locked.
    expect((await rejects(() => setReconStatus(store, user, ap.id, "ready"))).message).toMatch(/already verified/);
    expect((await rejects(() => runAccountTieout(store, user, ap.id))).message).toMatch(/verified/i);

    // The database itself refuses "verified" while anything is unexplained.
    const dirty = await rejects(() => raw.update("account_periods", S.checkingAp.id, { unexplained_cents: 4_200, recon_status: "verified" }));
    expect(dirty.message).toMatch(/recon_verified_requires_zero/);
    const drifted = await rejects(() => raw.update("account_periods", ap.id, { unexplained_cents: -1 }));
    expect(drifted.message).toMatch(/recon_verified_requires_zero/);
    expect((await store.get("account_periods", S.checkingAp.id))!).toMatchObject({ recon_status: "not_ready", unexplained_cents: 0 });

    const close = await store.find("close_periods", { entity_id: S.touring.id, period: PERIOD });
    expect(close?.status).toBe("reconciled");
  });

  it("7. open items: questions, the workbook, a simulated send, a returned workbook, internal notes stay inside", async () => {
    // Two questions written directly, on the second entity: one for the client and one CPA-only note.
    const fuel = await createQuestion(store, user, {
      entity_id: S.touring.id,
      audience: "client",
      category: "documents_needed",
      question_text: "Please send the receipt for the Shell fuel purchase in Denver on 11/27.",
      hold_item_ids: [],
      amount_cents: -8_640,
      period: PERIOD,
      internal_context: "Needed for the tour P&L. Not urgent.",
    });
    const note = await createQuestion(store, user, {
      entity_id: S.touring.id,
      audience: "internal",
      category: "tax_withholding",
      question_text: "Confirm whether Colorado nonresident withholding applies to the Red Rocks settlement.",
      hold_item_ids: [],
      amount_cents: null,
      period: PERIOD,
    });
    expect(fuel).toMatchObject({ audience: "client", status: "draft", client_id: S.client.id, entity_id: S.touring.id, times_sent: 0 });
    expect(note).toMatchObject({ audience: "internal", status: "open", client_id: S.client.id, times_sent: 0, first_sent_at: null });
    expect(note.question_no).toBe(fuel.question_no + 1);

    const items = await loadClientOpenItems(store, S.client.id);
    expect(items.questions.map((q) => q.id)).toEqual([S.clientQuestion.id, S.internalQuestion.id, fuel.id, note.id]);
    expect(items.holdsById.size).toBe(S.clientQuestion.hold_item_ids.length + S.internalQuestion.hold_item_ids.length);

    // Building the workbook records an export and marks nothing as sent.
    const built = await exportOpenItems(store, user, S.client.id);
    expect(built.questions.map((q) => q.id)).toEqual([S.clientQuestion.id, fuel.id]);
    expect(built.exportRow).toMatchObject({ client_id: S.client.id, created_by: user.name, sent_at: null, sent_to: [] });
    expect([...built.exportRow.question_ids].sort()).toEqual([S.clientQuestion.id, fuel.id].sort());
    expect((await store.get("open_questions", fuel.id))!).toMatchObject({ status: "draft", times_sent: 0, first_sent_at: null });

    // The workbook never carries an internal note or the CPA-only context.
    const sheets = await readWorkbook(built.bytes);
    const flat = sheets.flatMap((s) => s.rows.flat()).join("\n");
    expect(flat).toContain("Venmo payments to J Halvorsen");
    expect(flat).not.toContain("Colorado nonresident withholding");
    expect(flat).not.toContain("Q4 federal estimate");
    expect(flat).not.toContain("house sitter");

    // The CPA confirms a send made outside the app.
    const marked = await markExportSent(store, user, built.exportRow.id, "maya@vance.example");
    expect(marked.count).toBe(2);
    expect(marked.exportRow.sent_at).not.toBeNull();
    expect(marked.exportRow.sent_to).toEqual(["maya@vance.example"]);
    expect((await rejects(() => markExportSent(store, user, built.exportRow.id))).message).toMatch(/already marked as sent/);
    const afterMark = (await store.get("open_questions", fuel.id))!;
    expect(afterMark).toMatchObject({ status: "open", times_sent: 1, last_export_id: built.exportRow.id });
    expect(afterMark.first_sent_at).not.toBeNull();

    // Approve and Send: the email goes through sendApprovedEmail and is recorded as simulated.
    const sent = await sendOpenItems(store, user, S.client.id, {
      to: "maya@vance.example",
      cc: "jordan@northlight.example, maya@vance.example",
      subject: `${S.client.name}: open items for November 2026`,
      body: "Hi Maya,\n\nTwo items need your input. Please type your answers in the Client Response column and send the workbook back.\n\nThank you.",
    });
    expect(sent.count).toBe(2);
    expect(sent.log).toMatchObject({
      kind: "open_items",
      client_id: S.client.id,
      status: "simulated",
      provider: "simulated",
      approved_by: user.name,
      to_emails: ["maya@vance.example"],
      cc_emails: ["jordan@northlight.example"],
      attachment_names: [sent.fileName],
    });
    expect(sent.exportRow.sent_at).not.toBeNull();
    const afterSend = (await store.get("open_questions", fuel.id))!;
    expect(afterSend).toMatchObject({ status: "open", times_sent: 2, last_export_id: sent.exportRow.id });
    expect(Date.parse(afterSend.first_sent_at!)).toBe(Date.parse(afterMark.first_sent_at!));
    expect(Date.parse(afterSend.last_sent_at!)).toBe(Date.parse(sent.log.sent_at));

    // The client types an answer into the workbook and sends it back.
    const answer = "Those were for the house sitter while we were on tour. Personal, not business.";
    const returned = await answerWorkbook(built.bytes, new Map([[S.clientQuestion.question_no, answer]]));
    const preview = await previewImport(store, S.client.id, "open-items-returned.xlsx", returned);
    expect(preview.counts.new).toBe(1);
    const match = preview.matches.find((m) => m.outcome === "new")!;
    expect(match).toMatchObject({ question_no: S.clientQuestion.question_no, question_id: S.clientQuestion.id, answer });
    const imported = await importAnswers(store, user, S.client.id, [{ question_id: match.question_id!, answer: match.answer }], {
      file_name: preview.file_name,
      sha256: preview.sha256,
    });
    expect(imported).toMatchObject({ answered: 1, replaced: 0, holds_returned: S.clientQuestion.hold_item_ids.length });
    const answered = (await store.get("open_questions", S.clientQuestion.id))!;
    expect(answered).toMatchObject({ status: "answered", client_answer: answer, answer_source: "excel_import" });
    expect(answered.answered_at).not.toBeNull();
    // The held lines are back in the queue with the answer as their support. Nothing was approved for the CPA.
    for (const id of S.clientQuestion.hold_item_ids) {
      const hold = (await store.get("hold_items", id))!;
      expect(hold).toMatchObject({ status: "open", evidence_type: "document", confidence: "medium", decided_category: null });
      expect(hold.citation).toContain(`#${S.clientQuestion.question_no}`);
    }
    // The same workbook again changes nothing.
    expect((await previewImport(store, S.client.id, "open-items-returned.xlsx", returned)).counts.unchanged).toBe(1);

    // An answer given on a call is recorded by hand.
    const byHand = await answerManually(store, user, fuel.id, "Receipt sent to the bookkeeper on 12/02.");
    expect(byHand).toMatchObject({ status: "answered", answer_source: "manual" });

    // Reword a question: the old one is superseded and the new one starts as a draft with the next number.
    const vague = await createQuestion(store, user, {
      entity_id: S.music.id,
      audience: "client",
      category: "bank_deposits",
      question_text: "What is the deposit on 11/12?",
      hold_item_ids: [],
      amount_cents: null,
      period: PERIOD,
    });
    const reworded = await supersedeQuestion(store, user, vague.id, "What was the $1,850.00 mobile deposit on 11/12 for, and who paid it?");
    expect(reworded.old).toMatchObject({ status: "superseded", superseded_by: reworded.replacement.id });
    expect(reworded.replacement).toMatchObject({ status: "draft", audience: "client", entity_id: S.music.id, question_no: vague.question_no + 1 });
    const edited = await updateQuestionText(store, user, reworded.replacement.id, "What was the mobile deposit on 11/12 for, and who paid it?", "other");
    expect(edited.category).toBe("other");
    const dropped = await closeQuestion(store, user, edited.id, "Found the remittance in the vault.");
    expect(dropped.status).toBe("closed");

    // Internal notes: resolved with a note, never answered by a client, never marked as sent.
    expect((await rejects(() => answerManually(store, user, note.id, "n/a"))).message).toMatch(/Internal CPA notes/);
    expect((await rejects(() => closeQuestion(store, user, S.internalQuestion.id, " "))).message).toBeTruthy();
    const resolved = await closeQuestion(store, user, S.internalQuestion.id, "Confirmed with the owner: this is the LLC's Q4 estimate.");
    expect(resolved).toMatchObject({ status: "closed", times_sent: 0, first_sent_at: null });
    for (const id of S.internalQuestion.hold_item_ids) expect((await store.get("hold_items", id))!.status).toBe("open");
    const internalRows = await store.list("open_questions", { where: { client_id: S.client.id, audience: "internal" } });
    expect(internalRows).toHaveLength(2);
    for (const q of internalRows) expect(q).toMatchObject({ times_sent: 0, first_sent_at: null, last_sent_at: null, last_export_id: null });
    // The database refuses it as well.
    expect((await rejects(() => raw.update("open_questions", note.id, { times_sent: 1 }))).message).toMatch(/internal_never_sent/);
    expect((await rejects(() => raw.update("open_questions", note.id, { first_sent_at: new Date().toISOString() }))).message).toMatch(/internal_never_sent/);

    await refreshCloseStatus(store, S.music.id, PERIOD);
    await logsUnchanged();
  });

  it("8. packages: build, edit, a preliminary send, a final send, the Combined View", async () => {
    // MV Music still has open work, so only a preliminary copy can go out.
    const first = await getOrCreatePackage(store, user, S.client.id, S.music.id, PERIOD);
    expect(first.created).toBe(true);
    expect(first.pkg).toMatchObject({
      client_id: S.client.id,
      entity_id: S.music.id,
      scope: "entity",
      period: PERIOD,
      status: "draft",
      commentary_source: "rules",
      to_emails: ["maya@vance.example", "jordan@northlight.example"],
      cc_emails: ["sam@ledgerline.example"],
      approved_by: null,
      sent_at: null,
    });
    expect(first.pkg.commentary.length).toBeGreaterThan(0);
    expect(first.pkg.sections).toMatchObject({ pnl: true, balance_sheet: true, cash_summary: true, open_items: true });
    const again = await getOrCreatePackage(store, user, S.client.id, S.music.id, PERIOD);
    expect(again).toMatchObject({ created: false, pkg: { id: first.pkg.id } });
    // One package per client, entity and month: the database holds that line too.
    expect((await rejects(() => raw.insert("financial_packages", [{ client_id: S.client.id, entity_id: S.music.id, period: PERIOD }]))).message).toMatch(/duplicate key|unique/i);
    expect((await rejects(() => getOrCreatePackage(store, user, S.client.id, S.excluded.id, PERIOD))).message).toMatch(/excluded/);

    const edited = await updatePackage(store, user, first.pkg.id, {
      commentary: ["Touring income was the largest line in November.", "Two items are still open with the client and are listed at the back."],
      cc: "sam@ledgerline.example",
      subject: `${S.music.name}: November 2026 financial package`,
      sections: { project_pnl: false },
    });
    expect(edited).toMatchObject({ commentary_source: "manual", status: "draft" });
    expect(edited.commentary).toHaveLength(2);
    const regenerated = await regenerateCommentary(store, user, first.pkg.id);
    expect(regenerated.pkg.commentary_source).toBe("rules");
    expect(regenerated.pkg.commentary.length).toBeGreaterThan(0);

    const data = await loadPackageData(store, regenerated.pkg);
    expect(data.readiness.unreconciled.length).toBeGreaterThan(0);
    expect((await rejects(() => sendPackage(store, user, first.pkg.id, { preliminary: false }))).message).toMatch(/not reconciled to \$0\.00/);
    const prelim = await sendPackage(store, user, first.pkg.id, { preliminary: true });
    expect(prelim.preliminary).toBe(true);
    expect(prelim.log).toMatchObject({ kind: "package", status: "simulated", client_id: S.client.id, approved_by: user.name, attachment_names: [prelim.fileName] });
    expect((await store.get("financial_packages", first.pkg.id))!).toMatchObject({ status: "draft", approved_by: null, sent_at: null, email_log_id: null });
    expect((await store.find("close_periods", { entity_id: S.music.id, period: PERIOD }))!.package_sent_at).toBeNull();
    // The copy that went out is kept in private storage and can be downloaded again.
    const prelimPdf = await packagePdf(store, first.pkg.id, { preliminaryLogId: prelim.log.id });
    expect(prelimPdf).toMatchObject({ asSent: true, fileName: prelim.fileName });
    expect(Buffer.from(prelimPdf!.bytes.subarray(0, 5)).toString("latin1")).toBe("%PDF-");
    expect((await loadPackageData(store, first.pkg)).preliminarySends).toHaveLength(1);
    // The database refuses a package marked sent with no approver on record.
    expect((await rejects(() => raw.update("financial_packages", first.pkg.id, { status: "sent" }))).message).toMatch(/sent_package_needs_approval/);

    // MV Touring: every account is verified, so the final package goes out and the close is stamped.
    const touring = await getOrCreatePackage(store, user, S.client.id, S.touring.id, PERIOD);
    expect((await rejects(() => sendPackage(store, user, touring.pkg.id, { preliminary: true }))).message).toMatch(/no longer preliminary/);
    const final = await sendPackage(store, user, touring.pkg.id, { preliminary: false });
    expect(final.preliminary).toBe(false);
    expect(final.pkg).toMatchObject({ status: "sent", approved_by: user.name, email_log_id: final.log.id, entity_id: S.touring.id });
    expect(Date.parse(final.pkg.sent_at!)).toBe(Date.parse(final.log.sent_at));
    expect(final.close).toEqual([expect.objectContaining({ entity_id: S.touring.id, status: "package_sent" })]);
    const stamped = (await store.find("close_periods", { entity_id: S.touring.id, period: PERIOD }))!;
    expect(stamped.status).toBe("package_sent");
    expect(Date.parse(stamped.package_sent_at!)).toBe(Date.parse(final.log.sent_at));
    const sentPdf = await packagePdf(store, touring.pkg.id);
    expect(sentPdf).toMatchObject({ asSent: true, fileName: final.fileName });

    // A sent package is locked: in the service, and by the database trigger.
    expect((await rejects(() => updatePackage(store, user, touring.pkg.id, { subject: "Changed" }))).message).toMatch(/locked/);
    expect((await rejects(() => sendPackage(store, user, touring.pkg.id, { preliminary: false }))).message).toMatch(/locked/);
    expect((await rejects(() => raw.update("financial_packages", touring.pkg.id, { status: "draft" }))).message).toMatch(/sent package cannot be modified/);
    expect((await rejects(() => raw.update("financial_packages", touring.pkg.id, { to_emails: ["someone@else.example"] }))).message).toMatch(/sent package cannot be modified/);

    // The Combined View is one row with no entity. It is found again, not created twice.
    const combined = await getOrCreatePackage(store, user, S.client.id, null, PERIOD);
    expect(combined.created).toBe(true);
    expect(combined.pkg).toMatchObject({ scope: "combined", entity_id: null, client_id: S.client.id });
    expect(await getOrCreatePackage(store, user, S.client.id, null, PERIOD)).toMatchObject({ created: false, pkg: { id: combined.pkg.id } });
    const combinedSend = await sendPackage(store, user, combined.pkg.id, { preliminary: true });
    expect(combinedSend.log.status).toBe("simulated");
    expect((await store.list("financial_packages", { where: { client_id: S.client.id, period: PERIOD } }))).toHaveLength(3);

    const ws = await loadWorkspace();
    const snapshot = await loadCloseSnapshot();
    const overview = await loadPackagesOverview(store, {
      period: PERIOD,
      clients: ws.clients,
      entities: ws.entities,
      accounts: ws.accounts,
      accountPeriods: snapshot.accountPeriods,
      closePeriods: snapshot.closePeriods,
      holds: snapshot.holds,
      questions: snapshot.questions,
    });
    expect(overview.groups).toHaveLength(1);
    expect(overview.groups[0].cards.length).toBe(3);
    expect(overview.history.length).toBeGreaterThanOrEqual(3);
    await logsUnchanged();
  });
  it("9. touring: settlements, a withholding item, a label advance, intercompany pairs, a loan", async () => {
    const tourLines = await store.list("statement_lines", { where: { account_id: S.tour.id, period: PERIOD }, orderBy: "line_no" });
    const lineFor = (text: string) => {
      const line = tourLines.find((l) => l.description.includes(text));
      if (!line) throw new Error(`No Tour Checking line for "${text}".`);
      return line;
    };

    // The signed settlement goes into the vault once, however often it is uploaded.
    const pdf = enc(`%PDF-1.4\n% Red Rocks settlement ${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n`);
    const doc = await storeSettlementDocument(store, user, S.touring, { name: "red-rocks-settlement.pdf", bytes: pdf }, PERIOD);
    expect(doc).toMatchObject({ doc_type: "settlement", entity_id: S.touring.id, client_id: S.client.id, uploaded_by: user.name });
    expect((await storeSettlementDocument(store, user, S.touring, { name: "red-rocks-settlement (1).pdf", bytes: pdf }, PERIOD)).id).toBe(doc.id);
    expect(Buffer.from((await store.getFile(doc.storage_path))!).equals(Buffer.from(pdf))).toBe(true);

    const show = {
      entity_id: S.touring.id,
      city: "Morrison",
      region: "CO",
      currency: "USD",
      expected_account_id: S.tour.id,
      notes: null,
    };
    // A settlement cannot name another entity's account or document.
    expect(
      (await rejects(() => saveSettlement(store, user, { ...show, show_date: "2026-10-30", venue: "Red Rocks Amphitheatre", promoter: "Live Nation", gross_guarantee_cents: 2_000_000, overage_cents: 0, deductions: [], document_id: null, expected_account_id: S.checking.id }))).message,
    ).toMatch(/never mixed/);

    // Net per settlement is recomputed from the line items: 20,000.00 + 1,500.00 - 3,250.00 = 18,250.00.
    let redRocks = await saveSettlement(store, user, {
      ...show,
      show_date: "2026-10-30",
      venue: "Red Rocks Amphitheatre",
      promoter: "Live Nation",
      gross_guarantee_cents: 2_000_000,
      overage_cents: 150_000,
      deductions: [
        { kind: "agency_commission", label: "Agency commission 10%", amount_cents: 215_000 },
        { kind: "production", label: "Backline and production", amount_cents: 60_000 },
        { kind: "withholding", label: "Colorado nonresident withholding", amount_cents: 50_000 },
      ],
      document_id: doc.id,
    });
    expect(redRocks).toMatchObject({ entity_id: S.touring.id, net_per_settlement_cents: 1_825_000, status: "awaiting_deposit", document_id: doc.id, variance_cents: null });
    expect(redRocks.deductions).toHaveLength(3);
    let fillmore = await saveSettlement(store, user, {
      ...show,
      show_date: "2026-11-06",
      venue: "The Fillmore",
      city: "Denver",
      promoter: "AEG Presents",
      gross_guarantee_cents: 1_000_000,
      overage_cents: 0,
      deductions: [{ kind: "agency_commission", label: "Agency commission 5%", amount_cents: 50_000 }],
      document_id: null,
    });
    expect(fillmore.net_per_settlement_cents).toBe(950_000);

    // The page offers each settlement its entity's own deposits.
    const options = await loadDepositOptions(store, [redRocks, fillmore]);
    expect(options[redRocks.id].find((o) => o.exact)).toMatchObject({ line_id: lineFor("RED ROCKS").id, amount_cents: 1_825_000, variance_cents: 0 });
    expect(options[fillmore.id].some((o) => o.line_id === lineFor("FILLMORE").id && o.variance_cents === -10_000)).toBe(true);

    // A deposit that agrees to the cent is Matched. One that does not is a variance, shown as it is.
    redRocks = await matchSettlementDeposit(store, user, redRocks.id, lineFor("RED ROCKS").id);
    expect(redRocks).toMatchObject({ status: "matched", variance_cents: 0, matched_deposit_cents: 1_825_000, matched_statement_line_id: lineFor("RED ROCKS").id });
    expect((await rejects(() => matchSettlementDeposit(store, user, fillmore.id, lineFor("RED ROCKS").id))).message).toMatch(/already matched/);
    expect((await rejects(() => matchSettlementDeposit(store, user, fillmore.id, lineFor("SHELL OIL").id))).message).toMatch(/Only a deposit/);
    const otherEntityLine = (await store.list("statement_lines", { where: { account_id: S.checking.id, period: PERIOD }, limit: 1 }))[0];
    expect((await rejects(() => matchSettlementDeposit(store, user, fillmore.id, otherEntityLine.id))).message).toMatch(/different entity/);
    fillmore = await matchSettlementDeposit(store, user, fillmore.id, lineFor("FILLMORE").id);
    expect(fillmore).toMatchObject({ status: "variance", variance_cents: -10_000, matched_deposit_cents: 940_000 });
    // The database never lets a variance be called Matched.
    expect((await rejects(() => raw.update("show_settlements", fillmore.id, { status: "matched" }))).message).toMatch(/matched_means_zero_variance/);

    fillmore = await unmatchSettlement(store, user, fillmore.id);
    expect(fillmore).toMatchObject({ status: "awaiting_deposit", matched_statement_line_id: null, variance_cents: null });
    fillmore = await matchSettlementDeposit(store, user, fillmore.id, lineFor("FILLMORE").id);
    fillmore = await resolveSettlementVariance(store, user, fillmore.id, "The promoter kept $100.00 for a parking charge. See the email of 11/12.");
    expect(fillmore).toMatchObject({ status: "resolved", variance_cents: -10_000 });
    fillmore = await reopenSettlementVariance(store, user, fillmore.id);
    expect(fillmore).toMatchObject({ status: "variance", variance_cents: -10_000 });
    // Editing the figures restates the variance against the new net. It is never forced to zero.
    fillmore = await saveSettlement(
      store,
      user,
      {
        ...show,
        show_date: "2026-11-06",
        venue: "The Fillmore",
        city: "Denver",
        promoter: "AEG Presents",
        gross_guarantee_cents: 1_000_000,
        overage_cents: 0,
        deductions: [
          { kind: "agency_commission", label: "Agency commission 5%", amount_cents: 50_000 },
          { kind: "venue_costs", label: "Parking", amount_cents: 6_000 },
        ],
        document_id: null,
      },
      fillmore.id,
    );
    expect(fillmore).toMatchObject({ net_per_settlement_cents: 944_000, variance_cents: -4_000, status: "variance" });

    // Withholding ledger.
    const withheld = await createWithholding(store, user, {
      entity_id: S.touring.id,
      settlement_id: redRocks.id,
      jurisdiction: "Colorado",
      form: "DR 1083",
      tax_year: 2026,
      show_date: "2026-10-30",
      payer: "Live Nation",
      gross_cents: 2_150_000,
      withheld_cents: 50_000,
      notes: null,
    });
    expect(withheld).toMatchObject({ entity_id: S.touring.id, settlement_id: redRocks.id, certificate_status: "not_requested", requested_on: null });
    expect((await rejects(() => createWithholding(store, user, { entity_id: S.touring.id, settlement_id: redRocks.id, jurisdiction: "colorado", form: "", tax_year: 2026, show_date: null, payer: "Live Nation", gross_cents: 0, withheld_cents: 100, notes: null }))).message).toMatch(/already in the ledger/);
    expect((await rejects(() => createWithholding(store, user, { entity_id: S.music.id, settlement_id: redRocks.id, jurisdiction: "Utah", form: "", tax_year: 2026, show_date: null, payer: "Live Nation", gross_cents: 0, withheld_cents: 100, notes: null }))).message).toMatch(/different entity/);
    expect((await setCertificateStatus(store, user, withheld.id, "requested", "2026-11-05"))).toMatchObject({ certificate_status: "requested", requested_on: "2026-11-05" });
    const received = await setCertificateStatus(store, user, withheld.id, "received", "2026-12-01");
    expect(received).toMatchObject({ certificate_status: "received", requested_on: "2026-11-05", received_on: "2026-12-01", applied_on: null });
    expect((await rejects(() => setCertificateStatus(store, user, withheld.id, "applied_to_return", "2031-04-15"))).message).toBeTruthy();
    expect((await updateWithholdingNotes(store, user, withheld.id, "Certificate filed with the 2026 return workpapers.")).notes).toMatch(/workpapers/);

    // A label advance booked to income: a reclass to the liability account is proposed, nothing is posted.
    const tourTxns = await store.list("qbo_transactions", { where: { account_id: S.tour.id, period: PERIOD } });
    const advanceRow = tourTxns.find((t) => (t.memo ?? "").includes("Tour support advance"))!;
    expect(advanceRow).toMatchObject({ category: "Touring Income", amount_cents: 2_000_000 });
    expect((await rejects(() => proposeAdvanceReclass(store, user, advanceRow.id, "Touring Income"))).message).toMatch(/liability account/);
    const shellRow = tourTxns.find((t) => (t.memo ?? "").includes("SHELL OIL"))!;
    expect((await rejects(() => proposeAdvanceReclass(store, user, shellRow.id, "Label Advances (Recoupable)"))).message).toMatch(/not flagged/);
    const reclass = await proposeAdvanceReclass(store, user, advanceRow.id, "Label Advances (Recoupable)");
    expect(reclass).toMatchObject({ entity_id: S.touring.id, period: PERIOD, source: "guardrail", status: "proposed", from_account: "Touring Income", to_account: "Label Advances (Recoupable)", amount_cents: 2_000_000, qbo_row_ref: advanceRow.row_ref, decided_by: null });
    expect((await rejects(() => proposeAdvanceReclass(store, user, advanceRow.id, "Label Advances (Recoupable)"))).message).toMatch(/already exists/);

    // Intercompany: the transfer that left MV Music and arrived at MV Touring is found once.
    const scan = await scanIntercompany(store, user, S.client.id, PERIOD);
    expect(scan.created).toHaveLength(1);
    const pair = scan.created[0];
    expect(pair).toMatchObject({
      client_id: S.client.id,
      period: PERIOD,
      from_entity_id: S.music.id,
      to_entity_id: S.touring.id,
      from_account_id: S.checking.id,
      to_account_id: S.tour.id,
      amount_cents: 240_000,
      status: "suggested",
      detected_by: "auto",
      to_statement_line_id: lineFor("ONLINE TRANSFER FROM CHK").id,
    });
    expect((await scanIntercompany(store, user, S.client.id, PERIOD)).created).toHaveLength(0);
    expect((await decideIntercompanyPair(store, user, pair.id, "confirmed"))).toMatchObject({ status: "confirmed" });
    // A pair entered by hand is stored as confirmed. Rejecting one needs a note.
    const manual = await addManualPair(store, user, {
      client_id: S.client.id,
      from_account_id: S.tour.id,
      to_account_id: S.checking.id,
      txn_date: "2026-11-28",
      amount_cents: 50_000,
      kind: "paid_on_behalf",
      from_statement_line_id: null,
      to_statement_line_id: null,
      note: "MV Touring paid the MV Music storage unit.",
    });
    expect(manual).toMatchObject({ status: "confirmed", detected_by: "manual", from_entity_id: S.touring.id, to_entity_id: S.music.id, period: PERIOD, amount_cents: 50_000 });
    expect((await rejects(() => decideIntercompanyPair(store, user, manual.id, "rejected", " "))).message).toBeTruthy();
    expect((await decideIntercompanyPair(store, user, manual.id, "rejected", "Entered against the wrong month."))).toMatchObject({ status: "rejected" });
    // Two accounts of one entity are not an intercompany pair, in the service or in the database.
    expect((await rejects(() => addManualPair(store, user, { client_id: S.client.id, from_account_id: S.savings.id, to_account_id: S.checking.id, txn_date: "2026-11-28", amount_cents: 10_000, kind: "transfer", from_statement_line_id: null, to_statement_line_id: null, note: null }))).message).toBeTruthy();
    expect((await rejects(() => raw.update("intercompany_pairs", pair.id, { to_entity_id: S.music.id, to_account_id: S.savings.id }))).message).toMatch(/violates/);
    expect((await rejects(() => raw.update("intercompany_pairs", pair.id, { amount_cents: 0 }))).message).toMatch(/violates check constraint/);

    // A loan: the level payment and the whole schedule are stored, each row adding up to the cent.
    const { loan, payments } = await createLoan(store, user, {
      entity_id: S.touring.id,
      name: "Sprinter van loan",
      lender: "Harbor Equipment Finance",
      original_principal_cents: LOAN.principal,
      annual_rate_bps: LOAN.bps,
      term_months: LOAN.term,
      first_payment_date: LOAN.first,
      liability_account: "Equipment Loan Payable",
      interest_account: "Interest Expense",
      payment_account_id: S.tour.id,
      match_pattern: "HARBOR EQUIPMENT FINANCE",
      notes: null,
    });
    expect(loan).toMatchObject({ entity_id: S.touring.id, payment_cents: LOAN_PAYMENT, payment_account_id: S.tour.id });
    expect(payments).toHaveLength(LOAN.term);
    for (const p of payments) expect(p.principal_cents + p.interest_cents).toBe(p.payment_cents);
    expect(payments.reduce((s, p) => s + p.principal_cents, 0)).toBe(LOAN.principal);
    const bySeq = [...payments].sort((a, b) => a.seq - b.seq);
    expect(bySeq[0]).toMatchObject({ seq: 1, due_date: LOAN.first, interest_cents: 12_000, status: "scheduled", entity_id: S.touring.id });
    expect(bySeq[bySeq.length - 1].balance_after_cents).toBe(0);
    expect((await rejects(() => raw.update("loan_payments", bySeq[1].id, { interest_cents: bySeq[1].interest_cents + 1 }))).message).toMatch(/violates check constraint/);
    expect((await rejects(() => createLoan(store, user, { entity_id: S.touring.id, name: "Wrong account", lender: "Harbor", original_principal_cents: 100_000, annual_rate_bps: 500, term_months: 12, first_payment_date: "2026-12-01", liability_account: "Loan", interest_account: "Interest Expense", payment_account_id: S.checking.id, match_pattern: "HARBOR", notes: null }))).message).toMatch(/must belong to/);

    // QBO booked the whole November payment to the loan: the split disagrees with the schedule.
    const validated = await validateLoanPayment(store, user, loan.id, PERIOD);
    expect(validated.check.status).toBe("split_mismatch");
    expect(validated.payment).toMatchObject({ status: "split_mismatch", qbo_principal_cents: LOAN_PAYMENT, qbo_interest_cents: 0 });
    expect(validated.payment.qbo_row_ref).toBeTruthy();
    const corrections = await proposeLoanCorrection(store, user, loan.id, PERIOD);
    expect(corrections).toHaveLength(1);
    expect(corrections[0]).toMatchObject({ entity_id: S.touring.id, source: "loan", status: "proposed", from_account: "Equipment Loan Payable", to_account: "Interest Expense", amount_cents: 12_000, qbo_row_ref: validated.payment.qbo_row_ref });
    expect((await rejects(() => proposeLoanCorrection(store, user, loan.id, PERIOD))).message).toMatch(/already exists/);

    // The music modules are a client setting. Turned off, none of this can be written.
    const off = { name: S.client.name, code: S.client.code, kind: S.client.kind, music_modules_enabled: false, primary_contact_name: "Maya Vance", primary_contact_email: "maya@vance.example", manager_name: "Jordan Pike", manager_email: "jordan@northlight.example", bookkeeper_name: "Sam Ortiz", bookkeeper_email: "sam@ledgerline.example", notes: "Created by npm run check:loop." } satisfies registry.ClientInput;
    await registry.updateClient(store, user, S.client.id, off);
    expect((await rejects(() => scanIntercompany(store, user, S.client.id, PERIOD))).message).toMatch(/turned off/);
    S.client = (await registry.updateClient(store, user, S.client.id, { ...off, music_modules_enabled: true })).client;
    expect(S.client.music_modules_enabled).toBe(true);
    await logsUnchanged();
  });

  it("10. adjustments, drafts and the change log, a calendar event, settings, the audit log, the digest and the drift check", async () => {
    // ---- proposed adjustments: nothing is posted by the app, the CPA decides and confirms.
    const manual = await createManualAdjustment(store, user, {
      entityId: S.music.id,
      period: PERIOD,
      txnDate: "2026-11-18",
      description: "Move the Comcast charge on account 000123456789 from Utilities to Rent",
      fromAccount: "Utilities",
      toAccount: "Rent",
      amount: "1,129.99",
      reason: "The lease makes the landlord responsible for internet. Lease on file in the vault.",
    });
    expect(manual).toMatchObject({ entity_id: S.music.id, period: PERIOD, source: "manual", status: "proposed", amount_cents: 112_999, decided_by: null, decided_at: null, txn_date: "2026-11-18" });
    // Free text is stored masked.
    expect(manual.description).toContain("...6789");
    expect(manual.description).not.toMatch(/\d{9,}/);
    expect((await rejects(() => createManualAdjustment(store, user, { entityId: S.excluded.id, period: PERIOD, description: "x", fromAccount: "A", toAccount: "B", amount: "1.00", reason: "y" }))).message).toMatch(/excluded/);
    expect((await rejects(() => markAdjustmentPosted(store, user, manual.id))).message).toMatch(/Approve this adjustment/);
    // The database wants a CPA on anything that is no longer proposed.
    expect((await rejects(() => raw.update("proposed_adjustments", manual.id, { status: "approved" }))).message).toMatch(/adjustment_decision_needs_cpa/);
    const approved = await decideAdjustment(store, user, manual.id, "approved");
    expect(approved).toMatchObject({ status: "approved", decided_by: user.name });
    expect(approved.decided_at).not.toBeNull();
    const posted = await markAdjustmentPosted(store, user, manual.id);
    expect(posted).toMatchObject({ status: "posted", decided_by: user.name });
    expect(Date.parse(posted.decided_at!)).toBe(Date.parse(approved.decided_at!));
    expect((await rejects(() => decideAdjustment(store, user, manual.id, "rejected"))).message).toBeTruthy();
    // The two proposals from the touring step: one approved then withdrawn, one rejected.
    const touringAdjustments = await store.list("proposed_adjustments", { where: { entity_id: S.touring.id, period: PERIOD } });
    expect(touringAdjustments.map((a) => a.source).sort()).toEqual(["guardrail", "loan"]);
    const fromLoan = touringAdjustments.find((a) => a.source === "loan")!;
    const fromAdvance = touringAdjustments.find((a) => a.source === "guardrail")!;
    await decideAdjustment(store, user, fromLoan.id, "approved");
    expect((await decideAdjustment(store, user, fromLoan.id, "rejected"))).toMatchObject({ status: "rejected", decided_by: user.name });
    expect((await decideAdjustment(store, user, fromAdvance.id, "approved")).status).toBe("approved");

    // ---- drafts and the change log.
    const draft1 = await saveDraft(store, user, S.music.id, PERIOD, "Before the client answered");
    expect(draft1.previous).toBeNull();
    expect(draft1.changes).toHaveLength(0);
    expect(draft1.snapshot).toMatchObject({ entity_id: S.music.id, period: PERIOD, draft_no: 1, line_count: 34, created_by: user.name, label: "Before the client answered" });
    const draft1Lines = await store.list("draft_snapshot_lines", { where: { snapshot_id: draft1.snapshot.id } });
    expect(draft1Lines).toHaveLength(34);
    expect(draft1Lines.every((l) => l.entity_id === S.music.id)).toBe(true);
    expect(Object.values(draft1.snapshot.totals).reduce((s, n) => s + n, 0)).toBe(draft1Lines.reduce((s, l) => s + l.amount_cents, 0));
    // The CPA decides the Venmo lines the client answered, then freezes Draft 2.
    const holds = await checkingHolds();
    const venmo = pick(holds, "VENMO PAYMENT");
    const ownerDraw = { category: "Owner Draws", event: "GENERAL", bucket: "OWNER", payee: "J Halvorsen", detail: "House sitter, personal" };
    const decided = venmo.filter((h) => S.clientQuestion.hold_item_ids.includes(h.id));
    expect(decided.length).toBeGreaterThan(0);
    const basis = { kind: "client_confirmed" as const, note: `Open item #${S.clientQuestion.question_no}` };
    if (decided.length > 1 && new Set(decided.map((h) => h.group_key)).size === 1 && decided[0].group_key) {
      // One group of repetitive charges, approved with one classification. Each line keeps its own memo.
      const group = await approveHoldGroup(store, user, { hold_ids: decided.map((h) => h.id), classification: ownerDraw, basis, flags_confirmed: true });
      expect(group.approved).toBe(decided.length);
    } else {
      for (const h of decided) await approveHold(store, user, { hold_id: h.id, classification: ownerDraw, splits: null, basis, flags_confirmed: true, rule: null });
    }
    const draft2 = await saveDraft(store, user, S.music.id, PERIOD, "After the client answered");
    expect(draft2.snapshot.draft_no).toBe(2);
    expect(draft2.previous?.id).toBe(draft1.snapshot.id);
    expect(draft2.changes).toHaveLength(decided.length);
    const changeRows = await store.list("change_logs", { where: { to_snapshot_id: draft2.snapshot.id } });
    expect(changeRows).toHaveLength(decided.length);
    for (const ch of changeRows) {
      expect(ch).toMatchObject({ entity_id: S.music.id, period: PERIOD, from_snapshot_id: draft1.snapshot.id, new_category: "Owner Draws" });
      expect(Date.parse(ch.created_at)).toBe(Date.parse(draft2.snapshot.created_at));
    }
    // Nothing changed since: Draft 3 is saved with an empty change log. Draft numbers never repeat.
    const draft3 = await saveDraft(store, user, S.music.id, PERIOD);
    expect(draft3.snapshot.draft_no).toBe(3);
    expect(draft3.changes).toHaveLength(0);
    expect((await rejects(() => raw.insert("draft_snapshots", [{ entity_id: S.music.id, period: PERIOD, draft_no: 3, created_by: user.name }]))).message).toMatch(/duplicate key/);
    expect((await rejects(() => saveDraft(store, user, S.excluded.id, PERIOD))).message).toMatch(/excluded/);
    const inputs = await loadDraftInputs(store, S.music.id, PERIOD);
    expect(inputs.entity.id).toBe(S.music.id);

    // ---- calendar: milestones are written by the page's actions.
    const taxDate = { title: "Q4 federal estimate due", event_date: "2027-01-15", kind: "tax" as const, recurrence: "quarterly" as const, client_id: null, entity_id: S.music.id, notes: "Form 1040-ES voucher 4." };
    const milestoneId = done(await createMilestoneAction(taxDate)).id;
    // A milestone tied to an entity always carries that entity's client.
    expect((await store.get("calendar_events", milestoneId))!).toMatchObject({ client_id: S.client.id, entity_id: S.music.id, kind: "tax", recurrence: "quarterly", event_date: "2027-01-15" });
    expect((await updateMilestoneAction(milestoneId, { ...taxDate, client_id: S.client.id, event_date: "2027-01-19", notes: "Moved: the 15th is a bank holiday weekend." })).ok).toBe(true);
    expect((await store.get("calendar_events", milestoneId))!.event_date).toBe("2027-01-19");
    expect((await removeMilestoneAction(milestoneId)).ok).toBe(false);
    const custom = done(await createMilestoneAction({ title: "Send the tour P&L to management", event_date: "2026-12-28", kind: "custom", recurrence: "none", client_id: S.client.id, entity_id: null, notes: null }));
    expect((await removeMilestoneAction(custom.id)).ok).toBe(true);
    expect(await store.get("calendar_events", custom.id)).toBeNull();
    expect((await createMilestoneAction({ ...taxDate, entity_id: "00000000-0000-4000-8000-000000000000" })).ok).toBe(false);

    // ---- the audit log grows with every action above and cannot be edited or removed, by anyone signed in.
    const auditRows = await store.list("audit_logs", { where: { client_id: S.client.id }, orderBy: "created_at", ascending: false });
    expect(auditRows.length).toBeGreaterThan(100);
    expect(auditRows.every((r) => r.actor === user.name)).toBe(true);
    expect(auditRows[0].action).toBe("calendar.remove");
    const target = auditRows[auditRows.length - 1];
    await rejects(() => raw.update("audit_logs", target.id, { summary: "edited" }));
    await raw.remove("audit_logs", { id: target.id }).catch(() => undefined);
    const stillThere = await admin.from("audit_logs").select("id, summary").eq("id", target.id).maybeSingle();
    expect(stillThere.data).toMatchObject({ id: target.id, summary: target.summary });
    const emailRows = await store.list("email_logs", { where: { client_id: S.client.id } });
    expect(emailRows.length).toBeGreaterThanOrEqual(4);
    await rejects(() => raw.update("email_logs", emailRows[0].id, { status: "failed" }));
    await raw.remove("email_logs", { id: emailRows[0].id }).catch(() => undefined);
    const emailStill = await admin.from("email_logs").select("id, status").eq("id", emailRows[0].id).maybeSingle();
    expect(emailStill.data).toMatchObject({ id: emailRows[0].id, status: emailRows[0].status });

    // ---- settings and the digest. The settings row is shared by the whole practice, so the
    // digest address is set for these few calls and put back exactly as it was found.
    const settingsBefore = (await store.list("app_settings", { limit: 1 }))[0];
    expect(settingsBefore).toBeTruthy();
    const digestAddress = `digest-${tag.toLowerCase()}@zema.example`;
    const settingsInput = (email: string, frequency = settingsBefore.digest_frequency === "off" ? "weekly" : settingsBefore.digest_frequency) => ({
      practice_name: settingsBefore.practice_name,
      timezone: settingsBefore.timezone,
      unanswered_days: String(settingsBefore.unanswered_days),
      digest_frequency: frequency,
      digest_email: email,
      default_batch_size: String(settingsBefore.default_batch_size),
      date_window_days: String(settingsBefore.date_window_days),
    });
    try {
      // The address must be the practice's own: a client contact is refused at send time.
      await registry.updateSettings(store, user, settingsInput("maya@vance.example"));
      expect((await rejects(() => sendDigest(store, user.name))).message).toMatch(/client contact/);

      const saved = await registry.updateSettings(store, user, settingsInput(digestAddress));
      expect(saved.settings).toMatchObject({ id: settingsBefore.id, digest_email: digestAddress, practice_name: settingsBefore.practice_name });
      expect((await registry.updateSettings(store, user, settingsInput(digestAddress))).message).toMatch(/No changes/);
      expect((await rejects(() => registry.updateSettings(store, { ...user, role: "staff" }, settingsInput(digestAddress)))).message).toMatch(/Only the principal/);
      expect((await rejects(() => registry.updateSettings(store, user, settingsInput("")))).message).toMatch(/digest/i);

      const preview = await previewDigest(store);
      expect(preview).not.toBeNull();
      expect(preview!.period).toBe(digestPeriod(preview!.settings));
      const blockers = await collectBlockers(store, preview!.settings);
      if (preview!.period === PERIOD) {
        // This run's month is the digest month, and MV Music still has open work in it.
        expect(blockers.some((b) => b.client_code === S.client.code)).toBe(true);
        expect(preview!.digest).not.toBeNull();
      }
      const digest = await sendDigest(store, user.name);
      if (preview!.digest) {
        expect(digest).toMatchObject({ outcome: "simulated", to: digestAddress, error: null });
        const log = (await store.get("email_logs", digest.emailLogId!))!;
        expect(log).toMatchObject({ kind: "digest", client_id: null, to_emails: [digestAddress], cc_emails: [], approved_by: user.name, status: "simulated" });
        // The digest lists every client by code and never carries an account number.
        expect(log.body).not.toMatch(/\d{9,}/);
        const viaAction = await sendDigestAction();
        expect(viaAction).toMatchObject({ ok: true, data: { outcome: "simulated" } });
      } else {
        expect(digest.outcome).toBe("nothing_to_report");
      }
      // The scheduled run asks whether today's digest already went out. No scheduled send is made here.
      expect(await scheduledDigestSentOn(store, preview!.today, preview!.settings.timezone)).toBe(false);
    } finally {
      await restoreSettings(settingsBefore, ["maya@vance.example", digestAddress]);
    }
    expect((await store.list("app_settings", { limit: 1 }))[0]).toMatchObject({ id: settingsBefore.id, digest_email: settingsBefore.digest_email, digest_frequency: settingsBefore.digest_frequency });
    expect((await store.list("app_settings")).length).toBe(1);

    // ---- a staff member under RLS. The database lets only the principal write practice settings:
    // a staff session cannot create the row or change it, reads it like everyone else, and does
    // ordinary work (a stored document, a calendar date) like the principal.
    const staff = await signInAs(STAFF_EMAIL, "staff", STAFF_NAME);
    const staffRaw = new SupabaseStore(staff.client);
    const staffStore = tracked(staffRaw);
    expect((await rejects(() => staffRaw.insert("app_settings", [{}]))).message).toMatch(/row-level security/);
    await rejects(() => staffRaw.update("app_settings", settingsBefore.id, { unanswered_days: settingsBefore.unanswered_days + 1 }));
    expect((await registry.loadPracticeSettings(staffRaw)).id).toBe(settingsBefore.id);
    expect((await registry.loadPracticeSettings(store)).id).toBe(settingsBefore.id);
    const settingsRows = await admin.from("app_settings").select("id, unanswered_days");
    expect(settingsRows.data).toEqual([{ id: settingsBefore.id, unanswered_days: settingsBefore.unanswered_days }]);

    const staffDoc = await ingestUpload(staffStore, staff.user, {
      clientId: S.client.id,
      entityId: S.music.id,
      accountId: null,
      period: PERIOD,
      docType: "screenshot",
      fileName: "staff-upload-check.png",
      mimeType: "image/png",
      bytes: pngBytes(`staff ${tag}`),
    });
    expect(staffDoc.document).toMatchObject({ entity_id: S.music.id, uploaded_by: STAFF_NAME });
    expect(await staffRaw.getFile(staffDoc.document.storage_path)).not.toBeNull();
    holder.user = staff.user;
    holder.store = staffStore;
    try {
      const staffDate = done(await createMilestoneAction({ title: "Staff check of the tour month", event_date: "2026-12-29", kind: "custom", recurrence: "none", client_id: S.client.id, entity_id: null, notes: null }));
      expect((await removeMilestoneAction(staffDate.id)).ok).toBe(true);
      // Practice settings stay with the principal in the service too.
      expect((await rejects(() => registry.updateSettings(staffStore, staff.user, settingsInput(digestAddress)))).message).toMatch(/Only the principal/);
    } finally {
      holder.user = user;
      holder.store = store;
    }
    const staffAudit = await store.list("audit_logs", { where: { client_id: S.client.id, actor: STAFF_NAME } });
    expect(staffAudit.map((r) => r.action).sort()).toEqual(expect.arrayContaining(["calendar.create", "calendar.remove"]));

    // ---- tie-out inputs and hygiene alerts, as the tie-out page edits them.
    const apBefore = (await store.get("account_periods", S.checkingAp.id))!;
    expect(apBefore.feed_cutoff_date).toBe("2026-11-28");
    const balance = usd(apBefore.qbo_balance_cents!);
    // A balance on file cannot be blanked, and a verified month is locked.
    expect((await updateTieoutInputsAction(S.checkingAp.id, { feedCutoffDate: "2026-11-27", qboBalance: "" })).ok).toBe(false);
    expect((await updateTieoutInputsAction(S.tourAp.id, { feedCutoffDate: "2026-11-28", qboBalance: "1.00" })).ok).toBe(false);
    // The cutoff is moved a day earlier and back again. The stored unexplained amount is restated each time.
    expect(await updateTieoutInputsAction(S.checkingAp.id, { feedCutoffDate: "2026-11-27", qboBalance: balance })).toMatchObject({ ok: true, data: { changed: true, rerun: true } });
    expect((await store.get("account_periods", S.checkingAp.id))!).toMatchObject({ feed_cutoff_date: "2026-11-27", qbo_balance_cents: apBefore.qbo_balance_cents });
    expect(await updateTieoutInputsAction(S.checkingAp.id, { feedCutoffDate: "2026-11-28", qboBalance: balance })).toMatchObject({ ok: true, data: { changed: true } });
    expect(await updateTieoutInputsAction(S.checkingAp.id, { feedCutoffDate: "2026-11-28", qboBalance: balance })).toMatchObject({ ok: true, data: { changed: false } });
    expect((await store.get("account_periods", S.checkingAp.id))!).toMatchObject({ feed_cutoff_date: "2026-11-28", unexplained_cents: apBefore.unexplained_cents });
    const rerun = await runTieoutAction(S.checkingAp.id);
    expect(rerun.ok).toBe(true);
    const openAlerts = await store.list("hygiene_alerts", { where: { entity_id: S.music.id, period: PERIOD, status: "open" } });
    expect(openAlerts.length).toBeGreaterThanOrEqual(2);
    expect((await acknowledgeAlertAction(openAlerts[0].id)).ok).toBe(true);
    expect((await store.get("hygiene_alerts", openAlerts[0].id))!.status).toBe("acknowledged");
    expect((await resolveAlertAction(openAlerts[1].id, "ok")).ok).toBe(false);
    expect((await resolveAlertAction(openAlerts[1].id, "Checked in QBO: the second charge was refunded on 12/02.")).ok).toBe(true);
    expect((await store.get("hygiene_alerts", openAlerts[1].id))!).toMatchObject({ status: "resolved", resolved_note: "Checked in QBO: the second charge was refunded on 12/02." });

    // ---- drift: nothing changed in the verified month, so nothing is raised.
    const clean = await checkDrift(store, user, [S.music.id, S.touring.id]);
    expect(clean).toMatchObject({ checked: 1, drifted: 0, raised: 0, not_comparable: 0 });
    // Then QBO's register for the verified month comes back with one row recoded.
    const recoded = enc(tourRegisterCsv().replace("|| SHELL OIL DENVER CO,Ground Transportation", "|| SHELL OIL DENVER CO,Meals").replace("09:00:00 AM", "09:30:00 AM"));
    const reupload = await upload(S.touring, S.tour, "qbo_transaction_detail", "tour-checking-register-recoded.csv", recoded);
    expect(reupload.outcome).toBe("parsed");
    // The reconciliation is left exactly as it was signed off, and the change is flagged.
    expect((await store.get("account_periods", S.tourAp.id))!).toMatchObject({ recon_status: "verified", unexplained_cents: 0, qbo_fingerprint: S.tourAp.qbo_fingerprint });
    const driftAlerts = await store.list("hygiene_alerts", { where: { entity_id: S.touring.id, kind: "closed_period_drift" } });
    expect(driftAlerts).toHaveLength(1);
    expect(driftAlerts[0]).toMatchObject({ account_id: S.tour.id, period: PERIOD, status: "open", severity: "critical", amount_cents: null });
    expect(driftAlerts[0].detail).toMatch(/Ground Transportation/);
    expect(driftAlerts[0].detail).toMatch(/Meals/);
    expect(driftAlerts[0].qbo_transaction_ids).toHaveLength(1);
    // A second check finds the same month and does not raise it twice.
    const viaPage = await checkDriftAction();
    expect(viaPage).toMatchObject({ ok: true, data: { drifted: 1, raised: 0 } });
    // The month is restored in QBO and exported again: the fingerprint agrees and the alert is resolved by the CPA.
    const restored = enc(tourRegisterCsv().replace("09:00:00 AM", "09:45:00 AM"));
    expect((await upload(S.touring, S.tour, "qbo_transaction_detail", "tour-checking-register-restored.csv", restored)).outcome).toBe("parsed");
    expect(await checkDrift(store, user, [S.touring.id])).toMatchObject({ checked: 1, drifted: 0, raised: 0 });
    expect((await resolveAlertAction(driftAlerts[0].id, "The Shell row was recoded back to Ground Transportation in QBO.")).ok).toBe(true);
    await logsUnchanged();
  });

  it("11. close status and the page loaders on this data", async () => {
    holder.clientId = S.client.id;
    await refreshCloseStatus(store, S.music.id, PERIOD);
    await refreshCloseStatus(store, S.touring.id, PERIOD);
    const closes = await store.list("close_periods", { where: { entity_id: [S.music.id, S.touring.id, S.excluded.id], period: PERIOD } });
    expect(closes).toHaveLength(2);
    expect(closes.find((c) => c.entity_id === S.touring.id)!.status).toBe("package_sent");
    // MV Music is only as far along as its least advanced account: Reserve Savings has a statement and no tie-out yet.
    expect(closes.find((c) => c.entity_id === S.music.id)!.status).toBe("statements_uploaded");

    const ws = await loadWorkspace();
    expect(ws.client?.id).toBe(S.client.id);
    expect(ws.scope).toEqual({ clientId: S.client.id, period: PERIOD });
    expect(ws.entities).toHaveLength(3);
    expect(ws.includedEntities.map((e) => e.id).sort()).toEqual([S.music.id, S.touring.id].sort());
    expect(ws.includedAccounts.map((a) => a.id).sort()).toEqual([S.checking.id, S.savings.id, S.tour.id].sort());
    expect(ws.musicEnabled).toBe(true);

    const snapshot = await loadCloseSnapshot();
    expect(snapshot.accountPeriods.every((ap) => ap.entity_id === S.music.id || ap.entity_id === S.touring.id)).toBe(true);
    expect(snapshot.holds.every((h) => h.entity_id === S.music.id)).toBe(true);
    expect(snapshot.blockers.length).toBeGreaterThan(0);

    // The close tracker for the year, built from the same rows the page reads.
    const allAps = await store.list("account_periods", { where: { entity_id: ws.entities.map((e) => e.id) } });
    const matrix = buildMatrix({
      year: 2026,
      scopePeriod: PERIOD,
      today: todayISO(ws.settings.timezone),
      timezone: ws.settings.timezone,
      clients: ws.clients,
      entities: ws.entities,
      accounts: ws.accounts,
      accountPeriods: allAps,
    });
    expect(matrix.clients).toHaveLength(1);
    expect(trackedFrom(ws.accounts, allAps).get(S.tour.id)).toBe(PERIOD);

    const tieout = await loadTieoutData(store, S.checkingAp.id);
    expect(tieout).not.toBeNull();
    expect(tieout!.lines).toHaveLength(34);
    expect(tieout!.entity.id).toBe(S.music.id);
    expect(await loadTieoutData(store, "00000000-0000-4000-8000-000000000000")).toBeNull();

    const queue = await loadHoldQueue(store, { entities: ws.includedEntities, accounts: ws.includedAccounts, clientById: new Map([[S.client.id, S.client]]), period: PERIOD });
    expect(queue.holds.every((h) => h.entity_id === S.music.id)).toBe(true);
    const rules = await loadEntityRules(store, S.music);
    expect(rules.rules.some((r) => r.name === "Uber rides")).toBe(true);
    expect(Array.isArray(await loadRuleHistory(store, S.music.id))).toBe(true);
    const items = await loadClientOpenItems(store, S.client.id);
    expect(items.questions.every((q) => q.client_id === S.client.id)).toBe(true);
    const ready = await runAllReadyAction();
    expect(ready.ok).toBe(true);
    await logsUnchanged();
  });

  it("the whole run: entity separation, masking and append-only logs, checked with the service role", async () => {
    const mine = { [S.music.id]: S.music, [S.touring.id]: S.touring, [S.excluded.id]: S.excluded } as Record<string, Entity>;
    const entityIds = Object.keys(mine);
    const accountEntity = new Map<string, string>([
      [S.checking.id, S.music.id],
      [S.savings.id, S.music.id],
      [S.tour.id, S.touring.id],
      [S.excludedAccount.id, S.excluded.id],
    ]);

    // Every row of this run, table by table.
    const rows: Record<string, Row[]> = {};
    for (const table of ENTITY_TABLES) rows[table] = await allRows(table, "entity_id", entityIds);
    for (const table of CLIENT_TABLES) rows[table] = await allRows(table, "client_id", [S.client.id]);
    rows.intercompany_pairs = await allRows("intercompany_pairs", "client_id", [S.client.id]);
    rows.qbo_action_items = await allRows("qbo_action_items", "entity_id", entityIds);
    rows.loan_payments = await allRows("loan_payments", "entity_id", entityIds);
    const entityOf = (table: string) => new Map(rows[table].map((r) => [r.id as string, r.entity_id as string]));

    // 1. Every row sits in one of this client's entities, and what it points at is in the same entity.
    const owners: Record<string, Map<string, string>> = {
      account_id: accountEntity,
      expected_account_id: accountEntity,
      payment_account_id: accountEntity,
      document_id: entityOf("documents"),
      statement_document_id: entityOf("documents"),
      recon_document_id: entityOf("documents"),
      verification_document_id: entityOf("documents"),
      statement_line_id: entityOf("statement_lines"),
      matched_statement_line_id: entityOf("statement_lines"),
      qbo_transaction_id: entityOf("qbo_transactions"),
      account_period_id: entityOf("account_periods"),
      hold_item_id: entityOf("hold_items"),
      created_from_hold_id: entityOf("hold_items"),
      matched_rule_id: entityOf("standing_rules"),
      batch_id: entityOf("qbo_action_batches"),
      settlement_id: entityOf("show_settlements"),
      loan_id: entityOf("loan_schedules"),
      snapshot_id: entityOf("draft_snapshots"),
      from_snapshot_id: entityOf("draft_snapshots"),
      to_snapshot_id: entityOf("draft_snapshots"),
    };
    const arrayOwners: Record<string, Map<string, string>> = {
      statement_line_ids: entityOf("statement_lines"),
      qbo_transaction_ids: entityOf("qbo_transactions"),
      hold_item_ids: entityOf("hold_items"),
    };
    let checked = 0;
    for (const table of [...ENTITY_TABLES, "qbo_action_items", "loan_payments"]) {
      for (const row of rows[table]) {
        const entityId = row.entity_id as string;
        expect(entityIds, `${table} ${row.id} entity`).toContain(entityId);
        if ("client_id" in row && row.client_id !== null) expect(row.client_id, `${table} ${row.id} client`).toBe(S.client.id);
        for (const [column, owner] of Object.entries(owners)) {
          const ref = row[column];
          if (typeof ref !== "string") continue;
          expect(owner.get(ref), `${table}.${column} of ${row.id} points outside its entity`).toBe(entityId);
          checked += 1;
        }
        for (const [column, owner] of Object.entries(arrayOwners)) {
          const refs = row[column];
          if (!Array.isArray(refs)) continue;
          for (const ref of refs) {
            expect(owner.get(ref as string), `${table}.${column} of ${row.id} points outside its entity`).toBe(entityId);
            checked += 1;
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(500);
    for (const table of CLIENT_TABLES) {
      for (const row of rows[table]) {
        if (row.entity_id !== null && row.entity_id !== undefined) expect(entityIds, `${table} ${row.id} entity`).toContain(row.entity_id);
      }
    }
    // Intercompany pairs are the one explicit cross-entity row: each side's account belongs to that side's entity.
    expect(rows.intercompany_pairs.length).toBeGreaterThanOrEqual(2);
    for (const p of rows.intercompany_pairs) {
      expect(p.from_entity_id).not.toBe(p.to_entity_id);
      expect(accountEntity.get(p.from_account_id as string)).toBe(p.from_entity_id);
      expect(accountEntity.get(p.to_account_id as string)).toBe(p.to_entity_id);
      for (const side of ["from", "to"] as const) {
        const lineId = p[`${side}_statement_line_id`];
        if (typeof lineId === "string") expect(entityOf("statement_lines").get(lineId)).toBe(p[`${side}_entity_id`]);
      }
    }
    // The excluded entity is on file and was never worked: its upload is stored, and nothing else exists for it.
    for (const table of [...ENTITY_TABLES, "qbo_action_items", "loan_payments"]) {
      const forExcluded = rows[table].filter((r) => r.entity_id === S.excluded.id);
      if (table === "documents") expect(forExcluded).toHaveLength(1);
      else if (table === "accounts") expect(forExcluded).toHaveLength(1);
      else expect(forExcluded, `${table} has rows for the excluded entity`).toHaveLength(0);
    }
    // Every app table this run could reach holds rows of this run.
    for (const table of [...ENTITY_TABLES, ...CLIENT_TABLES, "intercompany_pairs", "qbo_action_items", "loan_payments"]) {
      expect(rows[table].length, `${table} has no row from this run`).toBeGreaterThan(0);
    }

    // 2. Masks and identifiers: last four only, and never a digit run longer than 8.
    const clientRow = (await admin.from("clients").select("*").eq("id", S.client.id).maybeSingle()).data as Row;
    const entityRows = (await admin.from("entities").select("*").in("id", entityIds)).data as Row[];
    const accountRows = await allRows("accounts", "entity_id", entityIds);
    for (const a of accountRows) expect(a.account_mask).toMatch(/^\d{4}$/);
    for (const e of entityRows) expect(String(e.ein_last4 ?? "")).toMatch(/^(\d{4})?$/);
    const identifierColumns: [string, Row[], string[]][] = [
      ["clients", [clientRow], ["code", "name", "notes"]],
      ["entities", entityRows, ["ein_last4", "name", "short_name", "qbo_company_name", "exclusion_reason"]],
      ["accounts", accountRows, ["account_mask", "name", "qbo_account_name", "institution", "feed_error_code", "exclusion_reason"]],
      ["coa_accounts", rows.coa_accounts, ["name", "number", "detail_type"]],
      ["statement_lines", rows.statement_lines, ["check_number"]],
      ["qbo_transactions", rows.qbo_transactions, ["row_ref", "doc_num"]],
      ["documents", rows.documents, ["file_name"]],
      ["loan_payments", rows.loan_payments, ["qbo_row_ref"]],
      ["loan_schedules", rows.loan_schedules, ["name", "lender", "liability_account", "interest_account", "match_pattern"]],
      ["proposed_adjustments", rows.proposed_adjustments, ["qbo_row_ref", "description", "from_account", "to_account", "reason"]],
      ["open_questions", rows.open_questions, ["question_text", "client_answer"]],
      ["email_logs", rows.email_logs, ["subject", "body", "attachment_names"]],
      ["financial_packages", rows.financial_packages, ["subject", "body", "commentary"]],
      ["draft_snapshots", rows.draft_snapshots, ["label"]],
      ["question_exports", rows.question_exports, ["file_name"]],
      ["report_lines", rows.report_lines, ["account_name", "section", "project"]],
      ["standing_rules", rows.standing_rules, ["name", "pattern", "payee_label"]],
      ["show_settlements", rows.show_settlements, ["venue", "promoter", "notes"]],
      ["withholding_items", rows.withholding_items, ["payer", "form", "notes"]],
    ];
    let scanned = 0;
    for (const [table, list, columns] of identifierColumns) {
      for (const row of list) {
        for (const column of columns) {
          const value = row[column];
          if (value === null || value === undefined) continue;
          expect(typeof value === "string" ? value : JSON.stringify(value), `${table}.${column} of ${row.id}`).not.toMatch(/\d{9,}/);
          scanned += 1;
        }
      }
    }
    expect(scanned).toBeGreaterThan(300);

    // 3. Audit and email logs: every row seen during the run is still there, byte for byte, and only more were added.
    const seenAudit = seenLogs.audit_logs.size;
    const seenEmail = seenLogs.email_logs.size;
    await logsUnchanged();
    expect(seenAudit).toBeGreaterThan(150);
    expect(seenEmail).toBeGreaterThanOrEqual(5);
    expect(seenLogs.audit_logs.size).toBeGreaterThanOrEqual(seenAudit);
    const auditForClient = await allRows("audit_logs", "client_id", [S.client.id]);
    expect(auditForClient.every((r) => r.actor === user.name || r.actor === STAFF_NAME)).toBe(true);
    for (const r of auditForClient) {
      if (r.entity_id !== null) expect(entityIds, `audit row ${r.id} entity`).toContain(r.entity_id);
    }

    // Every table the app writes was written through the store in this run.
    const expected = [...APP_TABLES].sort();
    expect([...written.keys()].sort()).toEqual(expected);
  });
});
