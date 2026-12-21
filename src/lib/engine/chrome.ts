/**
 * Claude for Chrome execution bridge. Pure functions.
 *
 * QuickBooks Online's API cannot categorize bank-feed lines or run a
 * reconciliation, so those clicks are done in the browser by Claude for Chrome.
 * This module turns CPA-approved decisions into small, exact instruction blocks,
 * and checks the run report that comes back against the batch's control totals.
 *
 * Nothing here talks to QBO. The app only writes text for the CPA to copy and
 * reads text the CPA pastes back.
 */

import type {
  Account,
  AccountPeriod,
  ActionItemStatus,
  BatchStatus,
  Entity,
  HoldItem,
  ID,
  ISODate,
  QboActionBatch,
  QboActionItem,
  ReconStatus,
  Split,
} from "@/lib/db/types";
import { HOLD_PENDING } from "@/lib/engine/close";
import { formatDateUS, formatUsd, maskAccount, noEmDash, periodLabel, plural, redactSensitive, toCents } from "@/lib/format";

// ---------------------------------------------------------------- labels

/** A batch the CPA approved is shown as "Ready": ready for Claude for Chrome. */
export const BATCH_STATUS_LABEL: Record<BatchStatus, string> = {
  draft: "Draft",
  approved: "Ready",
  in_progress: "In Progress",
  verified: "Verified in QBO",
  failed: "Failed",
};

export const RECON_STATUS_LABEL: Record<ReconStatus, string> = {
  not_ready: "Not Ready",
  ready: "Ready",
  in_progress: "In Progress",
  verified: "Verified in QBO",
};

/** Statuses in which a batch may be run in QBO: approved by the CPA and not yet closed out. */
export const BATCH_RUNNABLE: BatchStatus[] = ["approved", "in_progress"];

/** Batches that still stand between the account and its reconciliation. */
export const BATCH_UNVERIFIED: BatchStatus[] = ["draft", "approved", "in_progress"];

// ---------------------------------------------------------------- batch planning

export const MIN_BATCH_SIZE = 5;
export const MAX_BATCH_SIZE = 10;

/** Lines per batch: the entity's setting, kept inside the safe range of 5 to 10. */
export function clampBatchSize(size: number | null | undefined, fallback = 8): number {
  const wanted = typeof size === "number" && Number.isFinite(size) ? Math.round(size) : fallback;
  return Math.min(MAX_BATCH_SIZE, Math.max(MIN_BATCH_SIZE, wanted));
}

export interface PlannedBatch<H> {
  holds: H[];
  control_count: number;
  control_sum_cents: number;
}

/**
 * Put approved holds in date order and cut them into batches. The control totals
 * (line count and signed sum) travel with the batch and are what the run report
 * is checked against.
 */
export function planBatches<H extends Pick<HoldItem, "id" | "txn_date" | "amount_cents" | "bank_description">>(
  holds: H[],
  batchSize: number,
): PlannedBatch<H>[] {
  const size = clampBatchSize(batchSize);
  const ordered = [...holds].sort(
    (a, b) =>
      a.txn_date.localeCompare(b.txn_date) ||
      a.bank_description.localeCompare(b.bank_description) ||
      a.amount_cents - b.amount_cents ||
      a.id.localeCompare(b.id),
  );
  const out: PlannedBatch<H>[] = [];
  for (let i = 0; i < ordered.length; i += size) {
    const chunk = ordered.slice(i, i + size);
    out.push({
      holds: chunk,
      control_count: chunk.length,
      control_sum_cents: chunk.reduce((s, h) => s + h.amount_cents, 0),
    });
  }
  return out;
}

// ---------------------------------------------------------------- amounts as QBO shows them

export type QboColumn = "Spent" | "Received";

/** "-1234.56": signed, two decimals, no separators. The form used for control totals and exports. */
export function signedDecimal(cents: number): string {
  const abs = Math.abs(cents);
  return `${cents < 0 ? "-" : ""}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

/** "1,234.56" or "-1,234.56": a figure to type into a QBO field. */
export function formatQboEntry(cents: number): string {
  const abs = Math.abs(cents);
  const body = `${Math.floor(abs / 100).toLocaleString("en-US")}.${String(abs % 100).padStart(2, "0")}`;
  return cents < 0 ? `-${body}` : body;
}

/**
 * A bank-feed amount the way the For Review tab shows it: an unsigned figure in
 * the Spent or the Received column. The app stores amounts signed by their
 * effect on the account, so money out (and a card charge) is negative.
 */
export function qboAmount(cents: number): { column: QboColumn; text: string; signed: string } {
  return {
    column: cents < 0 ? "Spent" : "Received",
    text: `$${formatQboEntry(Math.abs(cents))}`,
    signed: signedDecimal(cents),
  };
}

const LIABILITY_TYPES: Account["account_type"][] = ["credit_card", "loan"];

/**
 * The ending balance as QBO's Reconcile screen expects it. A credit card (or
 * loan) balance owed is entered as a positive number, while the app stores it
 * negative.
 */
export function qboStatementBalance(account: Pick<Account, "account_type">, cents: number): number {
  if (!LIABILITY_TYPES.includes(account.account_type)) return cents;
  return cents === 0 ? 0 : -cents;
}

// ---------------------------------------------------------------- shared wording

type ChromeEntity = Pick<Entity, "name" | "qbo_company_name" | "posting_rules">;
type ChromeAccount = Pick<Account, "name" | "account_mask" | "account_type" | "qbo_account_name">;
type ChromeBatch = Pick<QboActionBatch, "id" | "batch_no" | "period" | "control_count" | "control_sum_cents">;
type ChromeItem = Pick<
  QboActionItem,
  "seq" | "match_date" | "match_amount_cents" | "match_description" | "target_category" | "memo" | "payee_blank" | "payee" | "splits"
>;

const ACCOUNT_KIND: Record<Account["account_type"], string> = {
  checking: "checking account",
  savings: "savings account",
  credit_card: "credit card",
  wallet: "wallet",
  loan: "loan",
  other: "account",
};

export function qboCompanyName(entity: Pick<Entity, "name" | "qbo_company_name">): string {
  return (entity.qbo_company_name || entity.name).trim();
}

/** The account name to pick in QBO. Any long number in it is reduced to its last four digits. */
export function qboAccountName(account: Pick<Account, "name" | "account_mask" | "qbo_account_name">): string {
  const name = account.qbo_account_name?.trim();
  return name ? redactSensitive(name) : `${account.name} ${maskAccount(account.account_mask)}`;
}

/** "Business Card ...2055 (credit card)". Only the last four digits ever appear. */
export function accountLine(account: ChromeAccount): string {
  return `${account.name} ${maskAccount(account.account_mask)} (${ACCOUNT_KIND[account.account_type]})`;
}

const bankText = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * Split lines in QBO terms. Splits may be stored signed like the parent line or
 * as plain positive amounts; either way they are shown relative to the parent,
 * so an ordinary split line is positive and a contra line is negative.
 */
export function qboSplits(parentCents: number, splits: Split[] | null | undefined): { category: string; amount_cents: number; memo: string }[] {
  if (!splits || splits.length === 0) return [];
  const sum = splits.reduce((s, x) => s + x.amount_cents, 0);
  const sameSign = sum === parentCents;
  const direction = parentCents < 0 ? -1 : 1;
  return splits.map((s) => ({
    category: s.category,
    amount_cents: sameSign ? s.amount_cents * direction : s.amount_cents,
    memo: s.memo ?? "",
  }));
}

/** True when the split lines add up to the parent line, in either storage convention. */
export function splitsFoot(parentCents: number, splits: Split[] | null | undefined): boolean {
  if (!splits || splits.length === 0) return true;
  const sum = splits.reduce((s, x) => s + x.amount_cents, 0);
  return sum === parentCents || sum === Math.abs(parentCents);
}

/**
 * What to do with the Vendor/Payee field on one line. The entity's blank-vendor
 * rule always wins: when it is on, the field stays blank whatever the line says.
 */
export function payeeRule(item: Pick<QboActionItem, "payee_blank" | "payee">, blankVendorOnFeed = false): string {
  if (blankVendorOnFeed || item.payee_blank) return "Leave Vendor/Payee blank. If QBO pre-filled a name, clear it.";
  const payee = item.payee?.trim();
  if (!payee) return "Leave Vendor/Payee blank: no payee was decided for this line.";
  return `Select the Vendor/Payee "${payee}" from the list. If it is not in the list, do not create a new vendor: leave the field blank and say so in the note for this line.`;
}

/** The entity's posting conventions, so the reader understands why a line is written the way it is. */
function entityConventions(entity: ChromeEntity): string[] {
  const rules = entity.posting_rules;
  const out: string[] = [];
  if (rules.blank_vendor_on_feed) out.push("This company keeps Vendor/Payee blank on bank-feed lines. The payee is carried in the memo instead.");
  else out.push("This company keeps the vendor name on bank-feed lines, so each line names the payee to select.");
  if (rules.structured_memo) out.push("Memos follow one format: EVENT | BUCKET | PAYEE | DETAIL || bank text. Paste them whole.");
  const notes = rules.notes?.replace(/\s+/g, " ").trim();
  if (notes) out.push(`House notes for this company: ${notes}`);
  return out;
}

// ---------------------------------------------------------------- hard stops

export interface HardStop {
  rule: string;
  reason: string;
}

/** The rules Claude for Chrome may never break, each with the reason it exists. */
export const HARD_STOPS: HardStop[] = [
  {
    rule: "Never delete or exclude a transaction.",
    reason:
      "An excluded bank line disappears from the books, so the account can no longer tie to the bank statement and the source record is lost.",
  },
  {
    rule: "Never create, edit or accept bank rules.",
    reason:
      "A bank rule changes how future lines post without the CPA seeing them. Decline every offer to create a rule from a transaction.",
  },
  {
    rule: "Never change an amount or a date.",
    reason: "Both come from the bank. Changing either breaks the tie between QBO and the statement.",
  },
  {
    rule: "Do not accept QBO's suggested match or category if it differs from the instruction.",
    reason: "QBO's suggestions are guesses. The category written here was approved by the CPA on evidence.",
  },
  {
    rule: "Stop the whole batch and report if any amount or date does not match exactly, or a line cannot be found.",
    reason:
      "A mismatch means QBO and this batch disagree, and the CPA has to look before anything more is posted. Never pick a line that is merely close.",
  },
  {
    rule: "Do only these lines and nothing else.",
    reason: "Every other line in For Review is still waiting for the CPA's decision.",
  },
];

// ---------------------------------------------------------------- batch prompt

export const RUN_REPORT_HEADER = "ZEMA RUN REPORT";
export const RUN_REPORT_FOOTER = "END REPORT";

export interface ChromePromptInput {
  batch: ChromeBatch;
  items: ChromeItem[];
  entity: ChromeEntity;
  account: ChromeAccount;
}

/**
 * The self-contained instruction block the CPA copies into Claude for Chrome:
 * where to work, each line's exact match criteria and what to set, the hard
 * stops with their reasons, and the run report to send back.
 */
export function buildChromePrompt({ batch, items, entity, account }: ChromePromptInput): string {
  const company = qboCompanyName(entity);
  const qboAccount = qboAccountName(account);
  const ordered = [...items].sort((a, b) => a.seq - b.seq);
  const n = ordered.length;
  const out: string[] = [];

  out.push("ZEMA CLOSE: QBO BANK FEED BATCH FOR CLAUDE FOR CHROME");
  out.push("");
  out.push(
    "You are working in QuickBooks Online (QBO) in this browser. A CPA has approved every line below. Do exactly what is written, in order, and nothing else.",
  );
  out.push("");
  out.push("BATCH");
  out.push(`Batch id: ${batch.id}`);
  out.push(`Batch number: ${batch.batch_no} (${periodLabel(batch.period)})`);
  out.push(`QBO company: ${company}`);
  out.push(`Account: ${accountLine(account)}`);
  out.push(`QBO account name: ${qboAccount}`);
  out.push(
    `Control totals: ${plural(batch.control_count, "line")}, signed sum ${signedDecimal(batch.control_sum_cents)} (Spent counts as negative, Received as positive)`,
  );
  out.push("");
  out.push("WHERE TO WORK");
  out.push(
    `1. Check that the company open in QBO is exactly "${company}". If it is any other company, stop and report. Do not switch companies yourself.`,
  );
  out.push("2. Go to Transactions > Bank transactions.");
  out.push(`3. Select the account "${qboAccount}" (ending in ${account.account_mask.slice(-4)}) and open the For Review tab.`);
  out.push("4. Work only in the For Review tab of this one account.");
  out.push("");
  out.push("HOW TO HANDLE EACH LINE");
  out.push("a. Find the For Review row whose date, amount and bank description all match the line exactly.");
  out.push("b. Open the row and choose Categorize.");
  out.push("c. Set the Category, paste the Memo exactly as written, and follow the Vendor/Payee rule.");
  out.push('d. Click Add (some QBO versions label it "Confirm"), then move to the next line.');
  out.push(
    "If several For Review rows share the same date, amount and description, they are interchangeable: use one row per line, and never the same row twice.",
  );
  out.push("");
  out.push(`LINES (${n})`);

  for (const item of ordered) {
    const amt = qboAmount(item.match_amount_cents);
    const splits = qboSplits(item.match_amount_cents, item.splits);
    out.push("");
    out.push(`LINE ${item.seq} of ${n}`);
    out.push(`Match date: ${formatDateUS(item.match_date)}`);
    out.push(`Match amount: ${amt.column} ${amt.text} (signed ${amt.signed})`);
    out.push(`Bank description: ${bankText(item.match_description)}`);
    if (splits.length > 0) {
      out.push(`Target category: split into ${plural(splits.length, "line")} (use Split). The split lines must total ${amt.text} exactly:`);
      for (const [k, s] of splits.entries()) {
        const memo = s.memo.trim() ? ` | Memo: ${bankText(s.memo)}` : "";
        out.push(`  ${k + 1}. Category: ${s.category} | Amount: ${formatQboEntry(s.amount_cents)}${memo}`);
      }
      out.push(`Summary category for this line: ${item.target_category}`);
    } else {
      out.push(`Target category: ${item.target_category}`);
    }
    out.push(
      item.memo.trim()
        ? `Memo (paste exactly): ${bankText(item.memo)}`
        : "Memo: none was decided for this line. Leave the memo as QBO shows it.",
    );
    out.push(`Vendor/Payee: ${payeeRule(item, entity.posting_rules.blank_vendor_on_feed)}`);
  }

  const conventions = entityConventions(entity);
  if (conventions.length > 0) {
    out.push("");
    out.push("WHY THE LINES LOOK THIS WAY (context only, never a reason to do anything a line does not say)");
    for (const c of conventions) out.push(`- ${c}`);
  }

  out.push("");
  out.push("HARD STOPS");
  out.push("These are not preferences. If following any instruction would break one of them, stop and report instead.");
  for (const [i, stop] of HARD_STOPS.entries()) {
    out.push(`${i + 1}. ${stop.rule}`);
    out.push(`   Reason: ${stop.reason}`);
  }

  out.push("");
  out.push("RUN REPORT (required)");
  out.push(
    "When you finish, or the moment you stop, reply with the report below. It is checked by machine against the control totals, so keep the format exactly and write nothing after it.",
  );
  out.push("");
  out.push(RUN_REPORT_HEADER);
  out.push(`batch: ${batch.id}`);
  out.push("lines_done: <number of lines you completed>");
  out.push("sum_done: <signed sum of the lines you completed>");
  out.push("1 | done");
  out.push("2 | not_found | <note>");
  out.push("3 | mismatch | <what QBO showed>");
  out.push(RUN_REPORT_FOOTER);
  out.push("");
  out.push("Report rules:");
  out.push("- The three numbered rows above only show the format. Replace them with your own rows.");
  out.push(`- One row for every line number above (${n} in all), in order: line number, status, optional note.`);
  out.push("- Statuses: done, not_found, mismatch, skipped. Use skipped for lines you did not attempt because the batch stopped.");
  out.push("- For mismatch, write what QBO showed (date and amount). For not_found, say what you searched for.");
  out.push(
    "- lines_done and sum_done describe what you actually did. Add up the amounts QBO showed for the lines you completed: Spent is negative, Received is positive. Write the sum like -1234.56, with no currency sign.",
  );
  out.push(
    `- Do not copy the control totals. If every line went through, your own figures will equal them: lines_done ${batch.control_count} and sum_done ${signedDecimal(batch.control_sum_cents)}.`,
  );

  return noEmDash(out.join("\n"));
}

// ---------------------------------------------------------------- run report parser

export type ReportLineStatus = "done" | "not_found" | "mismatch" | "skipped";

export interface ParsedReportLine {
  seq: number;
  status: ReportLineStatus;
  note: string | null;
}

export interface ParsedRunReport {
  /** True when the report could be read completely. */
  ok: boolean;
  batchId: string | null;
  linesDone: number | null;
  sumDoneCents: number | null;
  lines: ParsedReportLine[];
  /** What is wrong with the report, in plain words. Empty when ok. */
  errors: string[];
}

const STATUS_WORDS: [RegExp, ReportLineStatus][] = [
  [/^(?:not[\s_-]*found|notfound|missing)\b/i, "not_found"],
  [/^(?:not[\s_-]*attempted|not[\s_-]*done|skipped|skip)\b/i, "skipped"],
  [/^(?:mismatch(?:ed)?|amount[\s_-]*mismatch|date[\s_-]*mismatch)\b/i, "mismatch"],
  [/^(?:done|ok|complete[d]?|posted|categori[sz]ed|added|confirmed)\b/i, "done"],
];

/** Strip the decoration a chat reply tends to add: bullets, quotes, bold, code ticks, table pipes. */
function cleanReportLine(raw: string): string {
  return raw
    .replace(/[\u2212\u2012\u2013\u2014]/g, "-")
    .replace(/[`*]/g, "")
    .replace(/^[\s>•]+/, "")
    .replace(/^[-+]\s+/, "")
    .replace(/^\|\s*/, "")
    .replace(/\s*\|\s*$/, "")
    .trim();
}

function parseSum(value: string): number | null {
  const v = value.replace(/\b(?:usd|dollars?)\b/gi, "").trim();
  const direct = toCents(v);
  if (direct !== null) return direct === 0 ? 0 : direct;
  const token = v.match(/\(?[-+]?\s*\$?\s*[-+]?\d[\d,]*(?:\.\d+)?\)?/);
  if (!token) return null;
  const cents = toCents(token[0]);
  return cents === null ? null : cents === 0 ? 0 : cents;
}

/**
 * Read the run report Claude for Chrome sends back. Tolerant of prose before and
 * after it, of case and spacing, and of chat formatting. When the reply contains
 * the report header more than once (for example because it quotes the
 * instructions), the last one is used.
 */
export function parseRunReport(text: string | null | undefined): ParsedRunReport {
  const result: ParsedRunReport = { ok: false, batchId: null, linesDone: null, sumDoneCents: null, lines: [], errors: [] };
  const source = (text ?? "").replace(/\r\n?/g, "\n");
  if (!source.trim()) {
    result.errors.push("Paste the run report first.");
    return result;
  }

  // The body is whatever follows the last header, up to the footer.
  let body = source;
  let framed = false;
  const header = /zema\s+run\s+report/gi;
  let last = -1;
  for (let m = header.exec(source); m; m = header.exec(source)) last = m.index + m[0].length;
  if (last >= 0) {
    framed = true;
    body = source.slice(last);
    const footer = body.search(/\bend\s+(?:of\s+)?report\b/i);
    if (footer >= 0) body = body.slice(0, footer);
  }

  const seen = new Set<number>();
  let sawBatch = false;
  let sawCount = false;
  let sawSum = false;

  for (const raw of body.split("\n")) {
    const line = cleanReportLine(raw);
    if (!line) continue;

    const batch = line.match(/^batch(?:[\s_-]*id)?\s*[:=]\s*(.*)$/i);
    if (batch) {
      sawBatch = true;
      const id = batch[1].replace(/["'<>[\](){}]/g, " ").trim().split(/\s+/)[0] ?? "";
      if (/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id) && /\d/.test(id)) result.batchId = id.toLowerCase();
      else result.errors.push(`The batch id could not be read from "${line}".`);
      continue;
    }

    const count = line.match(/^lines?[\s_-]*done\s*[:=]\s*(.*)$/i);
    if (count) {
      sawCount = true;
      const n = count[1].trim().match(/^(\d+)\b/);
      if (n) result.linesDone = Number(n[1]);
      else result.errors.push(`lines_done is not a whole number: "${count[1].trim()}".`);
      continue;
    }

    const sum = line.match(/^sum[\s_-]*done\s*[:=]\s*(.*)$/i);
    if (sum) {
      sawSum = true;
      const cents = parseSum(sum[1]);
      if (cents !== null) result.sumDoneCents = cents;
      else result.errors.push(`sum_done is not an amount: "${sum[1].trim()}".`);
      continue;
    }

    const row = line.match(/^(?:line\s*)?#?(\d+)\s*(\||:|\)|\.(?=\s)|-(?=\s))\s*(.*)$/i);
    if (!row) continue;
    const seq = Number(row[1]);
    const rest = row[3].trim();
    const hit = STATUS_WORDS.find(([re]) => re.test(rest));
    if (!hit) {
      // Inside a framed report a numbered row must carry a status. Outside one it is just prose.
      if (framed || row[2] === "|") {
        result.errors.push(`Line ${seq}: the status "${rest.split(/[|:]/)[0].trim() || "(blank)"}" is not one of done, not_found, mismatch, skipped.`);
      }
      continue;
    }
    if (seen.has(seq)) {
      result.errors.push(`Line ${seq} appears more than once in the report.`);
      continue;
    }
    seen.add(seq);
    const note = rest
      .replace(hit[0], "")
      .replace(/^[\s|:,;-]+/, "")
      .trim();
    result.lines.push({ seq, status: hit[1], note: note ? noEmDash(note) : null });
  }

  if (!sawBatch) result.errors.push('The report has no "batch:" line.');
  if (!sawCount) result.errors.push('The report has no "lines_done:" line.');
  if (!sawSum) result.errors.push('The report has no "sum_done:" line.');
  if (result.lines.length === 0) result.errors.push('The report has no line rows such as "1 | done".');

  result.lines.sort((a, b) => a.seq - b.seq);
  result.ok = result.errors.length === 0;
  return result;
}

// ---------------------------------------------------------------- run report verification

type VerifyBatch = Pick<QboActionBatch, "id" | "control_count" | "control_sum_cents">;
type VerifyItem = Pick<QboActionItem, "id" | "seq" | "match_amount_cents" | "status" | "note">;

export interface VerifiedLine {
  itemId: ID;
  seq: number;
  /** What the report said about this line. "missing" means the report has no row for it. */
  reportStatus: ReportLineStatus | "missing";
  /** The status to store on the line. A line the report does not mention keeps its current status. */
  status: ActionItemStatus;
  note: string | null;
}

export interface RunVerification {
  /** The batch may be marked Verified in QBO. */
  canVerify: boolean;
  batchIdMatches: boolean;
  allDone: boolean;
  countMatches: boolean;
  sumMatches: boolean;
  controlCount: number;
  controlSumCents: number;
  reportedCount: number | null;
  reportedSumCents: number | null;
  /** Lines the report marks done, and the sum of their amounts in this batch. */
  doneCount: number;
  doneSumCents: number;
  lines: VerifiedLine[];
  /** Why the batch cannot be verified. Empty when it can. */
  problems: string[];
}

function storedNote(status: ReportLineStatus, note: string | null): string | null {
  switch (status) {
    case "done":
      return note;
    case "not_found":
      return note ? `Not found in For Review: ${note}` : "Not found in For Review.";
    case "mismatch":
      return note ? `Mismatch: ${note}` : "Mismatch reported without detail.";
    case "skipped":
      return note ? `Not attempted: ${note}` : "Not attempted.";
  }
}

const STORED_STATUS: Record<ReportLineStatus, ActionItemStatus> = {
  done: "done",
  not_found: "skipped",
  skipped: "skipped",
  mismatch: "mismatch",
};

/**
 * Compare a parsed run report with the batch. The batch may be verified only
 * when the report is readable, names this batch, marks every line done, and
 * echoes a line count and a sum that equal the control totals exactly.
 */
export function verifyRunReport(batch: VerifyBatch, items: VerifyItem[], parsed: ParsedRunReport): RunVerification {
  const ordered = [...items].sort((a, b) => a.seq - b.seq);
  const bySeq = new Map(parsed.lines.map((l) => [l.seq, l]));
  const problems: string[] = [...parsed.errors];

  const itemSum = ordered.reduce((s, i) => s + i.match_amount_cents, 0);
  const intact = ordered.length === batch.control_count && itemSum === batch.control_sum_cents;
  if (!intact) {
    problems.push(
      "This batch's control totals no longer agree with its own lines. Do not run it: mark it failed and create the batch again.",
    );
  }

  const batchIdMatches = parsed.batchId !== null && parsed.batchId === batch.id.trim().toLowerCase();
  if (parsed.batchId !== null && !batchIdMatches) {
    problems.push(`The report is for batch ${parsed.batchId}, not this batch (${batch.id}).`);
  }

  const lines: VerifiedLine[] = ordered.map((item) => {
    const row = bySeq.get(item.seq);
    if (!row) return { itemId: item.id, seq: item.seq, reportStatus: "missing", status: item.status, note: item.note };
    return {
      itemId: item.id,
      seq: item.seq,
      reportStatus: row.status,
      status: STORED_STATUS[row.status],
      note: storedNote(row.status, row.note),
    };
  });

  const done = lines.filter((l) => l.reportStatus === "done");
  const doneSeqs = new Set(done.map((l) => l.seq));
  const doneSumCents = ordered.filter((i) => doneSeqs.has(i.seq)).reduce((s, i) => s + i.match_amount_cents, 0);
  const allDone = ordered.length > 0 && done.length === ordered.length;

  for (const l of lines) {
    if (l.reportStatus === "missing") {
      if (parsed.lines.length > 0) problems.push(`Line ${l.seq} is not in the report.`);
    }
    else if (l.reportStatus === "not_found") problems.push(`Line ${l.seq} was not found in For Review.`);
    else if (l.reportStatus === "mismatch") problems.push(`Line ${l.seq} did not match what QBO showed.`);
    else if (l.reportStatus === "skipped") problems.push(`Line ${l.seq} was not attempted.`);
  }

  const known = new Set(ordered.map((i) => i.seq));
  const extra = parsed.lines.filter((l) => !known.has(l.seq)).map((l) => l.seq);
  for (const seq of extra) problems.push(`The report lists line ${seq}, which is not in this batch.`);

  const countMatches = parsed.linesDone !== null && parsed.linesDone === batch.control_count;
  if (parsed.linesDone !== null) {
    const reportedDone = parsed.lines.filter((l) => l.status === "done").length;
    if (parsed.linesDone !== reportedDone) {
      problems.push(`The report says lines_done ${parsed.linesDone} but marks ${plural(reportedDone, "line")} done.`);
    }
    if (!countMatches) {
      problems.push(`lines_done is ${parsed.linesDone}. The control count is ${batch.control_count}.`);
    }
  }

  const sumMatches = parsed.sumDoneCents !== null && parsed.sumDoneCents === batch.control_sum_cents;
  if (parsed.sumDoneCents !== null && !sumMatches) {
    const off = parsed.sumDoneCents - batch.control_sum_cents;
    const flipped = parsed.sumDoneCents === -batch.control_sum_cents;
    problems.push(
      `sum_done is ${formatUsd(parsed.sumDoneCents)}. The control total is ${formatUsd(batch.control_sum_cents)}, a difference of ${formatUsd(off)}.` +
        (flipped ? " The figure is the same with the opposite sign: Spent counts as negative." : ""),
    );
  }

  const canVerify =
    parsed.ok && intact && batchIdMatches && allDone && extra.length === 0 && countMatches && sumMatches && problems.length === 0;

  return {
    canVerify,
    batchIdMatches,
    allDone,
    countMatches,
    sumMatches,
    controlCount: batch.control_count,
    controlSumCents: batch.control_sum_cents,
    reportedCount: parsed.linesDone,
    reportedSumCents: parsed.sumDoneCents,
    doneCount: done.length,
    doneSumCents,
    lines,
    problems,
  };
}

/** How a stored line status reads in the runner view. A "skipped" line that was searched for and not found says so. */
export function itemStatusLabel(status: ActionItemStatus, note?: string | null): string {
  if (status === "done") return "Done";
  if (status === "mismatch") return "Mismatch";
  if (status === "skipped") return note?.startsWith("Not found") ? "Not found" : "Skipped";
  return "Pending";
}

// ---------------------------------------------------------------- reconciliation card

export interface ReconReadiness {
  ready: boolean;
  /** What still stands in the way, in plain words. */
  reasons: string[];
}

/**
 * Whether an account is ready to be reconciled in QBO: the tie-out has run and
 * is fully explained, no hold is waiting for a decision, and every approved
 * line has been posted and verified. Until then the reconcile cannot reach
 * $0.00 honestly, so the card is not offered.
 */
export function reconReadiness(
  ap: Pick<AccountPeriod, "account_id" | "period" | "tieout_run_at" | "unexplained_cents" | "statement_end_date" | "ending_balance_cents">,
  holds: Pick<HoldItem, "account_id" | "period" | "status">[],
  batches: Pick<QboActionBatch, "account_id" | "period" | "status">[],
): ReconReadiness {
  const reasons: string[] = [];
  const mine = <T extends { account_id: ID; period: string }>(rows: T[]) =>
    rows.filter((r) => r.account_id === ap.account_id && r.period === ap.period);
  const myHolds = mine(holds);

  if (ap.statement_end_date === null || ap.ending_balance_cents === null) {
    reasons.push("The statement ending date and ending balance are not on file yet.");
  }
  if (ap.tieout_run_at === null) {
    reasons.push("The tie-out has not been run for this month.");
  } else if (ap.unexplained_cents === null) {
    reasons.push("The tie-out has no result on file. Run it again.");
  } else if (ap.unexplained_cents !== 0) {
    reasons.push(`The tie-out has ${formatUsd(ap.unexplained_cents)} unexplained. Find the cause. Do not plug it.`);
  }
  const pending = myHolds.filter((h) => HOLD_PENDING.includes(h.status)).length;
  if (pending > 0) reasons.push(`${plural(pending, "hold")} still ${pending === 1 ? "needs" : "need"} a decision.`);
  const waiting = myHolds.filter((h) => h.status === "approved").length;
  if (waiting > 0) {
    reasons.push(`${plural(waiting, "approved line")} ${waiting === 1 ? "has" : "have"} not been batched and posted yet.`);
  }
  const unverified = mine(batches).filter((b) => BATCH_UNVERIFIED.includes(b.status)).length;
  if (unverified > 0) {
    reasons.push(`${plural(unverified, "batch", "batches")} ${unverified === 1 ? "is" : "are"} not verified in QBO yet.`);
  }
  return { ready: reasons.length === 0, reasons };
}

const RECON_DIFFERENCE_PREFIX = "QBO showed a Difference of ";

/** The note stored when the CPA types a Difference other than $0.00. The reconciliation stays in progress. */
export function reconDifferenceNote(differenceCents: number, note?: string | null): string {
  const extra = noEmDash(note ?? "").trim();
  return `${RECON_DIFFERENCE_PREFIX}${formatUsd(differenceCents)}. Not verified: the reconciliation stays in progress until QBO shows $0.00 with no adjustment.${extra ? ` ${extra}` : ""}`;
}

export function isReconDifferenceNote(note: string | null | undefined): boolean {
  return Boolean(note && note.startsWith(RECON_DIFFERENCE_PREFIX));
}

export interface ClearedBreakdown {
  /** Money out: payments on a bank account, charges on a card. */
  outCount: number;
  outSumCents: number;
  /** Money in: deposits on a bank account, payments and credits on a card. */
  inCount: number;
  inSumCents: number;
}

/** Count and total the statement lines by direction, the way QBO's Reconcile header shows them. */
export function clearedBreakdown(lines: { amount_cents: number }[]): ClearedBreakdown {
  const out = lines.filter((l) => l.amount_cents < 0);
  const inn = lines.filter((l) => l.amount_cents >= 0);
  return {
    outCount: out.length,
    outSumCents: Math.abs(out.reduce((s, l) => s + l.amount_cents, 0)),
    inCount: inn.length,
    inSumCents: inn.reduce((s, l) => s + l.amount_cents, 0),
  };
}

export interface ReconParams {
  company: string;
  qboAccount: string;
  isLiability: boolean;
  statementEndingDate: string;
  /** As typed into QBO. */
  endingBalance: string;
  endingBalanceCents: number;
  beginningBalance: string | null;
  expectedClearedCount: number;
  outLabel: string;
  inLabel: string;
}

export interface ReconPromptInput {
  entity: ChromeEntity;
  account: ChromeAccount;
  accountPeriod: Pick<AccountPeriod, "period" | "statement_end_date" | "ending_balance_cents" | "opening_balance_cents">;
  expectedClearedCount: number;
  cleared?: ClearedBreakdown | null;
}

/** The exact parameters of the Reconciliation Execution Card, in the form QBO expects them. */
export function reconParams({ entity, account, accountPeriod, expectedClearedCount }: ReconPromptInput): ReconParams {
  const isLiability = LIABILITY_TYPES.includes(account.account_type);
  const ending = qboStatementBalance(account, accountPeriod.ending_balance_cents ?? 0);
  const opening = accountPeriod.opening_balance_cents;
  return {
    company: qboCompanyName(entity),
    qboAccount: qboAccountName(account),
    isLiability,
    statementEndingDate: formatDateUS(accountPeriod.statement_end_date),
    endingBalance: formatQboEntry(ending),
    endingBalanceCents: ending,
    beginningBalance: opening === null ? null : formatQboEntry(qboStatementBalance(account, opening)),
    expectedClearedCount,
    outLabel: isLiability ? "Charges and cash advances" : "Payments",
    inLabel: isLiability ? "Payments and credits" : "Deposits",
  };
}

/**
 * The Reconciliation Execution Card as a prompt for Claude for Chrome: the
 * statement parameters, the expected cleared count and the one rule that
 * matters: finish only at a Difference of exactly $0.00 with zero adjustments.
 */
export function buildReconPrompt(input: ReconPromptInput): string {
  const { account, accountPeriod, cleared } = input;
  const p = reconParams(input);
  const end: ISODate | null = accountPeriod.statement_end_date;
  const out: string[] = [];

  out.push("ZEMA CLOSE: RECONCILIATION EXECUTION CARD FOR CLAUDE FOR CHROME");
  out.push("");
  out.push(
    "You are working in QuickBooks Online (QBO) in this browser. Reconcile one account with the exact parameters below. Do not change any transaction.",
  );
  out.push("");
  out.push("PARAMETERS");
  out.push(`QBO company: ${p.company}`);
  out.push(`Account: ${accountLine(account)}`);
  out.push(`QBO account name: ${p.qboAccount}`);
  out.push(`Period: ${periodLabel(accountPeriod.period)}`);
  out.push(`Statement Ending Date: ${p.statementEndingDate}`);
  out.push(`Ending Balance: ${p.endingBalance}`);
  if (p.isLiability) {
    out.push("  (QBO expects the balance owed on this account as a positive number. Enter it exactly as written here.)");
  }
  if (p.beginningBalance !== null) out.push(`Beginning Balance QBO should already show: ${p.beginningBalance}`);
  out.push(`Expected cleared transactions: ${p.expectedClearedCount}`);
  if (cleared) {
    out.push(`  ${p.outLabel}: ${cleared.outCount}, totaling ${formatUsd(cleared.outSumCents)}`);
    out.push(`  ${p.inLabel}: ${cleared.inCount}, totaling ${formatUsd(cleared.inSumCents)}`);
  }
  out.push("");
  out.push("STEPS");
  out.push(`1. Check that the company open in QBO is exactly "${p.company}". If it is any other company, stop and report.`);
  out.push("2. Go to Transactions > Reconcile (in some QBO versions: the Settings gear, then Reconcile).");
  out.push(`3. Choose the account "${p.qboAccount}" (ending in ${account.account_mask.slice(-4)}).`);
  if (p.beginningBalance !== null) {
    out.push(
      `4. Read the Beginning Balance QBO shows. If it is not ${p.beginningBalance}, stop and report: a transaction in an earlier reconciled month was changed.`,
    );
  } else {
    out.push("4. Read the Beginning Balance QBO shows and include it in your report.");
  }
  out.push(`5. Enter Statement Ending Date ${p.statementEndingDate} and Ending Balance ${p.endingBalance}, then click Start reconciling.`);
  out.push(
    `6. Mark as cleared the transactions dated on or before ${formatDateUS(end)} that came through the bank feed for this statement. Leave unmarked anything that is not on the bank statement, such as a check that has not been cashed. You should end with ${plural(p.expectedClearedCount, "cleared transaction")}.`,
  );
  out.push("7. Read the Difference shown at the top of the screen.");
  out.push("");
  out.push("STRICT RULE");
  out.push("Finish ONLY when the Difference is exactly $0.00 with zero adjustments.");
  out.push("- If the Difference is exactly $0.00: click Finish now, then send the report.");
  out.push(
    '- If the Difference is not $0.00: do not click Finish. Never use "Finish now" with an adjustment entry, and decline any offer to add an adjustment. Reason: an adjustment forces the books to agree with the bank without explaining why, which hides a real error. Click Save for later, then stop and report the exact Difference and the first few uncleared items (date, amount, description).',
  );
  out.push("");
  out.push("ALSO NEVER");
  out.push(
    "- Never edit, delete, void or exclude a transaction, and never change an amount or a date. Reason: the CPA has to see what is wrong before anything is changed.",
  );
  out.push("- Never undo an earlier reconciliation. Reason: it reopens months that are already closed.");
  out.push("- Reconcile only this account and only this statement.");
  out.push("");
  out.push("REPORT (required)");
  out.push("When you finish or stop, reply with this report and write nothing after it:");
  out.push("");
  out.push("ZEMA RECON REPORT");
  out.push(`account: ${maskAccount(account.account_mask)}`);
  out.push(`statement_ending_date: ${p.statementEndingDate}`);
  out.push(`ending_balance: ${p.endingBalance}`);
  out.push("beginning_balance: <what QBO showed>");
  out.push("cleared_count: <number of transactions you marked cleared>");
  out.push("difference: <the Difference QBO showed, for example 0.00>");
  out.push("adjustments: <none, or describe>");
  out.push("finished: <yes or no>");
  out.push("uncleared: <none, or the first few uncleared items: date | amount | description>");
  out.push("END REPORT");

  return noEmDash(out.join("\n"));
}

// ---------------------------------------------------------------- JSON export

export interface BatchJsonLine {
  seq: number;
  /** ISO date and the same date as QBO shows it. */
  match_date: ISODate;
  match_date_qbo: string;
  /** Signed: money out is negative. */
  match_amount_cents: number;
  match_amount: string;
  /** The column and unsigned figure in the For Review tab. */
  qbo_column: QboColumn;
  qbo_amount: string;
  description: string;
  target_category: string;
  memo: string;
  payee_blank: boolean;
  payee: string | null;
  splits: { category: string; amount_cents: number; amount: string; memo: string }[];
  status: ActionItemStatus;
}

export interface BatchJson {
  schema: "zema.qbo_action_batch.v1";
  batch_id: ID;
  batch_no: number;
  period: string;
  status: BatchStatus;
  approved_by: string | null;
  approved_at: string | null;
  qbo_company: string;
  account: { name: string; mask: string; qbo_account_name: string; type: Account["account_type"] };
  where: string;
  control_totals: { count: number; sum_cents: number; sum: string };
  lines: BatchJsonLine[];
  hard_stops: HardStop[];
  run_report: { header: string; footer: string; statuses: ReportLineStatus[] };
}

export interface BatchJsonInput {
  batch: Pick<QboActionBatch, "id" | "batch_no" | "period" | "status" | "control_count" | "control_sum_cents" | "approved_by" | "approved_at">;
  items: (ChromeItem & Pick<QboActionItem, "status">)[];
  entity: ChromeEntity;
  account: ChromeAccount;
}

/** The "Export Batch JSON" shape, for scripted browser workflows. Account identifiers are masked. */
export function batchToJson({ batch, items, entity, account }: BatchJsonInput): BatchJson {
  const ordered = [...items].sort((a, b) => a.seq - b.seq);
  const blank = entity.posting_rules.blank_vendor_on_feed;
  return {
    schema: "zema.qbo_action_batch.v1",
    batch_id: batch.id,
    batch_no: batch.batch_no,
    period: batch.period,
    status: batch.status,
    approved_by: batch.approved_by,
    approved_at: batch.approved_at,
    qbo_company: qboCompanyName(entity),
    account: {
      name: account.name,
      mask: maskAccount(account.account_mask),
      qbo_account_name: qboAccountName(account),
      type: account.account_type,
    },
    where: "Transactions > Bank transactions > For Review",
    control_totals: {
      count: batch.control_count,
      sum_cents: batch.control_sum_cents,
      sum: signedDecimal(batch.control_sum_cents),
    },
    lines: ordered.map((item) => {
      const amt = qboAmount(item.match_amount_cents);
      return {
        seq: item.seq,
        match_date: item.match_date,
        match_date_qbo: formatDateUS(item.match_date),
        match_amount_cents: item.match_amount_cents,
        match_amount: amt.signed,
        qbo_column: amt.column,
        qbo_amount: amt.text,
        description: noEmDash(bankText(item.match_description)),
        target_category: item.target_category,
        memo: noEmDash(bankText(item.memo)),
        payee_blank: blank || item.payee_blank,
        payee: blank || item.payee_blank ? null : item.payee?.trim() || null,
        splits: qboSplits(item.match_amount_cents, item.splits).map((s) => ({
          category: s.category,
          amount_cents: s.amount_cents,
          amount: signedDecimal(s.amount_cents),
          memo: noEmDash(bankText(s.memo)),
        })),
        status: item.status,
      };
    }),
    hard_stops: HARD_STOPS,
    run_report: { header: RUN_REPORT_HEADER, footer: RUN_REPORT_FOOTER, statuses: ["done", "not_found", "mismatch", "skipped"] },
  };
}
