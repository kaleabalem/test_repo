/**
 * Open items: the pure logic behind the client question list.
 *
 *   - category labels and order
 *   - the client-facing structure: category, numbered question, rolled-up charges
 *   - the sheets of the client workbook (built by `buildWorkbook` in src/lib/excel.ts)
 *   - reading a returned workbook back into answers, and matching them to questions
 *   - the email draft that carries the workbook
 *
 * Nothing here touches the store. Everything that leaves the building is passed
 * through `scrub`, so identifiers are masked to their last four digits and no em
 * dash is ever written. Internal CPA notes and `internal_context` are never read
 * into any client-facing output.
 */

import type {
  Account,
  Client,
  Entity,
  HoldItem,
  HoldStatus,
  ID,
  ISODate,
  OpenQuestion,
  QuestionCategory,
  QuestionStatus,
  Timestamp,
} from "@/lib/db/types";
import type { ParsedSheet, SheetColumn, SheetRow, SheetSpec } from "@/lib/excel";
import { clientSafe, daysBetween, formatDate, formatDateUS, maskAccount, periodLabel, plural, todayISO, truncate } from "@/lib/format";

// ---------------------------------------------------------------- labels

/** Client-facing category order, exactly as the client sees it. "Other" is always last. */
export const CATEGORY_ORDER: readonly QuestionCategory[] = [
  "bank_deposits",
  "card_bank_charges",
  "settlements",
  "personal_owner",
  "transfers_intercompany",
  "tax_withholding",
  "documents_needed",
  "other",
];

export const CATEGORY_LABEL: Record<QuestionCategory, string> = {
  bank_deposits: "Bank Deposits",
  card_bank_charges: "Card & Bank Charges",
  settlements: "Settlements",
  personal_owner: "Personal/Owner Payments",
  transfers_intercompany: "Transfers & Intercompany",
  tax_withholding: "Tax & Withholding",
  documents_needed: "Documents Still Needed",
  other: "Other",
};

export const STATUS_LABEL: Record<QuestionStatus, string> = {
  draft: "Draft",
  open: "Open",
  answered: "Answered",
  superseded: "Superseded",
  closed: "Closed",
};

/** Statuses that go into a client export or email. */
export const EXPORTABLE_STATUSES: readonly QuestionStatus[] = ["draft", "open"];

export const SHEET_NAME = "Open Items";
export const NUMBER_HEADER = "#";
export const RESPONSE_HEADER = "Client Response";
export const EXPORT_INSTRUCTION =
  "Please type your answers in the Client Response column and send this file back to us.";

// ---------------------------------------------------------------- text safety

/**
 * Text that is about to leave the building. `clientSafe` masks identifiers and
 * removes em dashes; this also masks any digit run of eight or more that is
 * glued to letters (for example a bank reference like REF0012345678).
 */
export function scrub(text: string | null | undefined): string {
  return clientSafe(text).replace(/\d{8,}/g, (m) => `...${m.slice(-4)}`);
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The calendar date of a timestamp in the practice's timezone. */
export function dateOf(ts: Timestamp, timezone = "America/New_York"): ISODate {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? ts.slice(0, 10) : todayISO(timezone, d);
}

// ---------------------------------------------------------------- grouping

export interface Lookups {
  entities?: ReadonlyMap<ID, Pick<Entity, "short_name" | "name" | "is_excluded">>;
  accounts?: ReadonlyMap<ID, Pick<Account, "name" | "account_mask">>;
}

/** One held bank or card line behind a question, in client-safe form. */
export interface ChargeRow {
  hold_id: ID;
  date: ISODate;
  /** Bank description with identifiers masked. */
  description: string;
  amount_cents: number;
  /** "Business Card ...2055". Empty when the account is unknown. */
  account: string;
  status: HoldStatus;
}

export interface GroupedQuestion {
  question: OpenQuestion;
  /** Stable per-client number. */
  no: number;
  /** Entity short name. Every question belongs to exactly one entity. */
  entity: string;
  entity_excluded: boolean;
  /** Linked held lines of the same entity, in date order. */
  charges: ChargeRow[];
  /** True when the question covers several lines, shown as a sub-table with a total. */
  rolled_up: boolean;
  /** Main row: the single line's date, or null. */
  date: ISODate | null;
  /** Main row: the single line's bank text, or a one-line summary of the rolled-up lines. */
  description: string;
  /** What the question is about: the linked lines summed, or the amount stored on the question. */
  amount_cents: number | null;
  /** Linked hold ids that could not be shown (missing, or belonging to another entity). */
  missing_holds: number;
}

export interface CategoryGroup {
  category: QuestionCategory;
  label: string;
  questions: GroupedQuestion[];
}

function accountLabel(account: Pick<Account, "name" | "account_mask"> | undefined): string {
  if (!account) return "";
  return scrub(`${account.name} ${maskAccount(account.account_mask)}`.trim());
}

function lineNoun(charges: ChargeRow[]): string {
  if (charges.every((c) => c.amount_cents < 0)) return "charge";
  if (charges.every((c) => c.amount_cents > 0)) return "deposit";
  return "transaction";
}

export function describeQuestion(
  question: OpenQuestion,
  holdsById: ReadonlyMap<ID, HoldItem>,
  lookups: Lookups = {},
): GroupedQuestion {
  const entity = lookups.entities?.get(question.entity_id);
  const charges: ChargeRow[] = [];
  let missing = 0;
  for (const id of question.hold_item_ids) {
    const hold = holdsById.get(id);
    // Entity separation: a line from another entity is never shown under this question.
    if (!hold || hold.entity_id !== question.entity_id) {
      missing += 1;
      continue;
    }
    charges.push({
      hold_id: hold.id,
      date: hold.txn_date,
      description: scrub(oneLine(hold.bank_description)),
      amount_cents: hold.amount_cents,
      account: accountLabel(lookups.accounts?.get(hold.account_id)),
      status: hold.status,
    });
  }
  charges.sort((a, b) => a.date.localeCompare(b.date) || a.description.localeCompare(b.description));

  const rolled = charges.length > 1;
  let description = "";
  if (rolled) {
    const accounts = new Set(charges.map((c) => c.account));
    const where = accounts.size === 1 && charges[0].account ? ` on ${charges[0].account}` : "";
    description = `${plural(charges.length, lineNoun(charges))}${where}, listed below`;
  } else if (charges.length === 1) {
    description = charges[0].account ? `${charges[0].description}\n${charges[0].account}` : charges[0].description;
  }

  return {
    question,
    no: question.question_no,
    entity: scrub(entity?.short_name || entity?.name || ""),
    entity_excluded: Boolean(entity?.is_excluded),
    charges,
    rolled_up: rolled,
    date: charges.length === 1 ? charges[0].date : null,
    description,
    amount_cents: charges.length > 0 ? charges.reduce((s, c) => s + c.amount_cents, 0) : question.amount_cents,
    missing_holds: missing,
  };
}

/**
 * The client-facing structure: by category in the house order, then by the
 * stable question number. A question that covers several held lines carries
 * them as `charges`, to be shown as a compact sub-table with a total.
 */
export function groupQuestions(
  questions: readonly OpenQuestion[],
  holdsById: ReadonlyMap<ID, HoldItem>,
  lookups: Lookups = {},
): CategoryGroup[] {
  const byCategory = new Map<QuestionCategory, GroupedQuestion[]>();
  for (const q of [...questions].sort((a, b) => a.question_no - b.question_no)) {
    const category = CATEGORY_ORDER.includes(q.category) ? q.category : "other";
    const list = byCategory.get(category) ?? [];
    list.push(describeQuestion(q, holdsById, lookups));
    byCategory.set(category, list);
  }
  return CATEGORY_ORDER.filter((c) => byCategory.has(c)).map((category) => ({
    category,
    label: CATEGORY_LABEL[category],
    questions: byCategory.get(category)!,
  }));
}

// ---------------------------------------------------------------- already-asked memory

/** Days since an open client question was last sent. Null when it is not waiting on the client. */
export function unansweredDays(question: OpenQuestion, today: ISODate, timezone?: string): number | null {
  if (question.audience !== "client" || question.status !== "open" || !question.last_sent_at) return null;
  return Math.max(0, daysBetween(dateOf(question.last_sent_at, timezone), today));
}

export interface OpenItemsSummary {
  total: number;
  draft: number;
  open: number;
  answered: number;
  superseded: number;
  closed: number;
  /** Age of the oldest open question since it was first sent. Null when nothing is open. */
  oldest_open_days: number | null;
  /** Open questions that have gone unanswered for the reminder threshold or longer. */
  overdue: number;
}

export function summarize(
  questions: readonly OpenQuestion[],
  today: ISODate,
  unansweredThreshold: number,
  timezone?: string,
): OpenItemsSummary {
  const out: OpenItemsSummary = {
    total: questions.length,
    draft: 0,
    open: 0,
    answered: 0,
    superseded: 0,
    closed: 0,
    oldest_open_days: null,
    overdue: 0,
  };
  for (const q of questions) {
    out[q.status] += 1;
    if (q.status !== "open") continue;
    if (q.first_sent_at) {
      const age = Math.max(0, daysBetween(dateOf(q.first_sent_at, timezone), today));
      out.oldest_open_days = Math.max(out.oldest_open_days ?? 0, age);
    }
    const quiet = unansweredDays(q, today, timezone);
    if (quiet !== null && quiet >= unansweredThreshold) out.overdue += 1;
  }
  return out;
}

// ---------------------------------------------------------------- client workbook

/** Client questions that go out: drafts and open items of entities that are not excluded. Never an internal note. */
export function exportableQuestions(
  questions: readonly OpenQuestion[],
  entities?: Lookups["entities"],
): OpenQuestion[] {
  return questions
    .filter(
      (q) =>
        q.audience === "client" &&
        EXPORTABLE_STATUSES.includes(q.status) &&
        !entities?.get(q.entity_id)?.is_excluded,
    )
    .sort((a, b) => a.question_no - b.question_no);
}

export const EXPORT_COLUMNS: SheetColumn[] = [
  { key: "no", header: NUMBER_HEADER, type: "int", width: 8 },
  { key: "category", header: "Category", width: 24 },
  { key: "entity", header: "Entity", maxWidth: 24 },
  { key: "date", header: "Date", type: "date", width: 12 },
  { key: "description", header: "Description", maxWidth: 46 },
  { key: "amount", header: "Amount", type: "money" },
  { key: "question", header: "Question", width: 58 },
  { key: "first_asked", header: "First Asked", type: "date", width: 13 },
  { key: "status", header: "Status", width: 10 },
  { key: "response", header: RESPONSE_HEADER, input: true, width: 50 },
];

export interface ExportInput {
  client: Pick<Client, "name">;
  questions: readonly OpenQuestion[];
  holdsById: ReadonlyMap<ID, HoldItem>;
  lookups?: Lookups;
  /** The date printed on the workbook. */
  asOf: ISODate;
  timezone?: string;
}

/**
 * The sheets of the client workbook: one "Open Items" tab with a section row
 * per category, one numbered row per question, the rolled-up lines as sub rows
 * with a total, and an empty Client Response column for the client to type in.
 *
 * Only client-audience questions in draft or open status are written. The
 * question's `internal_context` is never read here.
 */
export function buildExportSheets(input: ExportInput): SheetSpec[] {
  const lookups = input.lookups ?? {};
  const questions = exportableQuestions(input.questions, lookups.entities);
  const groups = groupQuestions(questions, input.holdsById, lookups);

  const rows: SheetRow[] = [];
  for (const group of groups) {
    rows.push({ kind: "section", values: { category: group.label } });
    for (const item of group.questions) {
      const q = item.question;
      rows.push({
        kind: "data",
        values: {
          no: item.no,
          category: group.label,
          entity: item.entity,
          date: item.date,
          description: item.description,
          amount: item.rolled_up ? null : item.amount_cents,
          question: scrub(q.question_text),
          first_asked: q.first_sent_at ? dateOf(q.first_sent_at, input.timezone) : null,
          status: q.first_sent_at ? "Open" : "New",
          response: "",
        },
      });
      if (!item.rolled_up) continue;
      const accounts = new Set(item.charges.map((c) => c.account));
      item.charges.forEach((c, i) => {
        rows.push({
          kind: "sub",
          values: {
            no: `${item.no}.${i + 1}`,
            date: c.date,
            description: accounts.size > 1 && c.account ? `${c.description}\n${c.account}` : c.description,
            amount: c.amount_cents,
            response: "",
          },
        });
      });
      rows.push({
        kind: "total",
        values: { description: `Total, item ${item.no}`, amount: item.amount_cents },
      });
    }
  }

  return [
    {
      name: SHEET_NAME,
      title: [
        scrub(input.client.name),
        `Open items as of ${formatDate(input.asOf, { year: true })}`,
        EXPORT_INSTRUCTION,
      ],
      columns: EXPORT_COLUMNS,
      rows,
    },
  ];
}

/** "MV_Open-Items_2026-12-21.xlsx" */
export function exportFileName(client: Pick<Client, "code" | "name">, asOf: ISODate): string {
  const code = (client.code || client.name).replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "Client";
  return `${code}_Open-Items_${asOf}.xlsx`;
}

// ---------------------------------------------------------------- reading a returned workbook

export interface ParsedAnswer {
  question_no: number;
  /** The client's response. Responses typed next to individual charges are appended, one per line. */
  answer: string;
  /** The question wording found in the file, used to catch a workbook from another client or an old cycle. */
  question_text: string | null;
  /** Sheet rows (1-based) the response came from. */
  rows: number[];
}

export interface ParsedWorkbook {
  /** False when no sheet has both a "#" and a "Client Response" column. */
  found: boolean;
  sheet: string | null;
  /** First title line of the sheet: the client name printed on the export. */
  title: string | null;
  answers: ParsedAnswer[];
  warnings: string[];
}

const MAX_ANSWER_CHARS = 4000;

interface HeaderMatch {
  row: number;
  no: number;
  response: number;
  category: number;
  date: number;
  description: number;
  question: number;
}

const norm = (s: string | undefined) => (s ?? "").replace(/\s+/g, " ").trim().toLowerCase();

function findHeader(rows: string[][]): HeaderMatch | null {
  for (let r = 0; r < Math.min(rows.length, 80); r++) {
    const cells = rows[r].map(norm);
    const no = cells.findIndex((c) => c === "#" || c === "no." || c === "no" || c === "item #" || c === "item");
    const response = cells.findIndex((c) => c.startsWith("client response"));
    if (no < 0 || response < 0) continue;
    return {
      row: r,
      no,
      response,
      category: cells.indexOf("category"),
      date: cells.indexOf("date"),
      description: cells.indexOf("description"),
      question: cells.indexOf("question"),
    };
  }
  return null;
}

function cleanAnswer(raw: string | undefined): string {
  return (raw ?? "").replace(/\r\n?/g, "\n").trim();
}

function quote(text: string): string {
  return `"${truncate(oneLine(text), 80)}"`;
}

/**
 * Read a workbook the client sent back (rows from `readWorkbook`). The header
 * row is found by its text, so added title lines, moved columns or an extra
 * sheet do not break the import.
 *
 * Returns one answer per question number. A number that appears on two rows,
 * or a response typed next to an individual charge instead of the numbered
 * row, is kept (attached to the parent question) and reported as a warning.
 */
export function parseAnswers(sheets: readonly ParsedSheet[]): ParsedWorkbook {
  const warnings: string[] = [];
  let target: { sheet: ParsedSheet; header: HeaderMatch } | null = null;
  for (const sheet of sheets) {
    const header = findHeader(sheet.rows);
    if (header) {
      target = { sheet, header };
      break;
    }
  }
  if (!target) {
    return {
      found: false,
      sheet: null,
      title: null,
      answers: [],
      warnings: [`No sheet has both a "${NUMBER_HEADER}" column and a "${RESPONSE_HEADER}" column. Is this the open items workbook?`],
    };
  }

  const { sheet, header } = target;
  const cell = (row: string[], col: number) => (col >= 0 ? (row[col] ?? "").trim() : "");
  const title = header.row > 0 ? sheet.rows[0].find((c) => c.trim() !== "")?.trim() ?? null : null;

  interface Bucket {
    rows: number[];
    numberedRows: number[];
    main: string[];
    sub: string[];
    text: string | null;
  }
  const buckets = new Map<number, Bucket>();
  const bucket = (n: number): Bucket => {
    let b = buckets.get(n);
    if (!b) {
      b = { rows: [], numberedRows: [], main: [], sub: [], text: null };
      buckets.set(n, b);
    }
    return b;
  };

  let parent: number | null = null;
  for (let r = header.row + 1; r < sheet.rows.length; r++) {
    const row = sheet.rows[r];
    const rowNo = r + 1;
    const noText = cell(row, header.no);
    const response = cleanAnswer(row[header.response]);
    const main = /^#?\s*(\d{1,7})(?:\.0+)?$/.exec(noText);
    const sub = main ? null : /^#?\s*(\d{1,7})\.(\d+)$/.exec(noText);

    if (main) {
      const n = Number(main[1]);
      parent = n;
      const b = bucket(n);
      b.numberedRows.push(rowNo);
      b.text ??= cell(row, header.question) || null;
      if (response) {
        b.rows.push(rowNo);
        if (!b.main.includes(response)) b.main.push(response);
      }
      continue;
    }

    const others = row.filter((c, i) => i !== header.response && c.trim() !== "").length;
    if (sub) parent = Number(sub[1]);
    else if (others === 0) parent = null; // a blank row ends the item above it
    else if (cell(row, header.category) !== "") parent = null; // a category band

    if (!response) continue;
    if (parent === null) {
      warnings.push(`Row ${rowNo} has a response but no item number next to it, so it was skipped: ${quote(response)}`);
      continue;
    }
    const description = cell(row, header.description);
    const label = /^total\b/i.test(description) ? "" : [cell(row, header.date), oneLine(description)].filter(Boolean).join(" ");
    const b = bucket(parent);
    b.rows.push(rowNo);
    b.sub.push(label ? `${label}: ${response}` : response);
    warnings.push(
      `Item ${parent}: a response on row ${rowNo} was typed next to ${label ? "an individual line" : "a row without a number"}. It is attached to item ${parent}.`,
    );
  }

  const answers: ParsedAnswer[] = [];
  for (const [n, b] of [...buckets.entries()].sort((a, c) => a[0] - c[0])) {
    if (b.numberedRows.length > 1) {
      warnings.push(
        `Item ${n} appears on ${b.numberedRows.length} rows (${b.numberedRows.join(", ")}).${b.main.length > 1 ? " The responses differ, so both were kept, one per line." : ""}`,
      );
    }
    let answer = [...b.main, ...b.sub].join("\n").trim();
    if (!answer) continue;
    if (answer.length > MAX_ANSWER_CHARS) {
      answer = `${answer.slice(0, MAX_ANSWER_CHARS).trimEnd()}...`;
      warnings.push(`Item ${n}: the response is very long and was cut at ${MAX_ANSWER_CHARS.toLocaleString("en-US")} characters.`);
    }
    answers.push({ question_no: n, answer, question_text: b.text, rows: b.rows });
  }

  return { found: true, sheet: sheet.name, title, answers, warnings };
}

// ---------------------------------------------------------------- matching answers to questions

export type MatchOutcome =
  /** No answer yet: will be applied. */
  | "new"
  /** Already answered with different text: old and new are shown, the CPA chooses. */
  | "conflict"
  /** Already answered with the same text: nothing to do. */
  | "unchanged"
  /** No client question has this number. */
  | "unknown"
  /** The question was superseded or closed: not applied. */
  | "inactive";

export interface AnswerMatch {
  question_no: number;
  answer: string;
  outcome: MatchOutcome;
  question_id: ID | null;
  question_text: string | null;
  status: QuestionStatus | null;
  /** The answer already on file, for conflicts and unchanged rows. */
  previous_answer: string | null;
  /** Held lines linked to the question. */
  hold_count: number;
  /** Anything the CPA should know before applying. */
  note: string | null;
}

export interface MatchResult {
  matches: AnswerMatch[];
  counts: Record<MatchOutcome, number>;
}

const sameText = (a: string | null | undefined, b: string | null | undefined) => norm(scrub(a)) === norm(scrub(b));

/**
 * Map parsed answers onto a client's questions by their stable number. Only
 * client-audience questions can match: an internal CPA note never receives a
 * client answer, whatever number the file carries.
 */
export function matchAnswers(parsed: readonly ParsedAnswer[], questions: readonly OpenQuestion[]): MatchResult {
  const clientQuestions = questions.filter((q) => q.audience === "client");
  const byNo = new Map(clientQuestions.map((q) => [q.question_no, q]));
  const byId = new Map(clientQuestions.map((q) => [q.id, q]));
  const counts: Record<MatchOutcome, number> = { new: 0, conflict: 0, unchanged: 0, unknown: 0, inactive: 0 };

  const matches = parsed.map((p): AnswerMatch => {
    const q = byNo.get(p.question_no);
    const answer = scrub(p.answer).trim();
    if (!q) {
      counts.unknown += 1;
      return {
        question_no: p.question_no,
        answer,
        outcome: "unknown",
        question_id: null,
        question_text: null,
        status: null,
        previous_answer: null,
        hold_count: 0,
        note: `No client item has the number ${p.question_no}. This response is not applied.`,
      };
    }

    const notes: string[] = [];
    let outcome: MatchOutcome;
    if (q.status === "superseded" || q.status === "closed") {
      outcome = "inactive";
      const replacement = q.superseded_by ? byId.get(q.superseded_by) : null;
      notes.push(
        q.status === "superseded"
          ? `Item ${q.question_no} was replaced${replacement ? ` by item ${replacement.question_no}` : ""}, so this response is not applied. Record it on the replacement by hand if it still fits.`
          : `Item ${q.question_no} is closed, so this response is not applied.`,
      );
    } else if (q.client_answer && q.client_answer.trim() !== "") {
      if (sameText(q.client_answer, answer)) outcome = "unchanged";
      else {
        outcome = "conflict";
        notes.push("This item already has an answer. Tick it to replace the answer on file.");
      }
    } else {
      outcome = "new";
    }
    if (p.question_text && !sameText(p.question_text, q.question_text)) {
      notes.push("The wording in the file differs from this item as it stands now. Check that this is the right workbook.");
    }
    counts[outcome] += 1;
    return {
      question_no: p.question_no,
      answer,
      outcome,
      question_id: q.id,
      question_text: q.question_text,
      status: q.status,
      previous_answer: q.client_answer,
      hold_count: q.hold_item_ids.length,
      note: notes.length > 0 ? notes.join(" ") : null,
    };
  });

  return { matches, counts };
}

// ---------------------------------------------------------------- answers and held lines

const CITATION_ANSWER_CHARS = 180;

/** The support line written on a held transaction when the client answers its question. */
export function answerCitation(questionNo: number, answeredOn: ISODate, answer: string): string {
  return `Client answer to item #${questionNo} on ${formatDateUS(answeredOn)}: "${truncate(oneLine(scrub(answer)), CITATION_ANSWER_CHARS)}"`;
}

/** True when a hold's support line was written by `answerCitation` for this question. */
export function isAnswerCitation(citation: string | null | undefined, questionNo: number): boolean {
  return Boolean(citation?.startsWith(`Client answer to item #${questionNo} on `));
}

// ---------------------------------------------------------------- email draft

export interface EmailDraft {
  subject: string;
  body: string;
}

function joinNumbers(nos: number[]): string {
  if (nos.length <= 1) return nos.join("");
  return `${nos.slice(0, -1).join(", ")} and ${nos[nos.length - 1]}`;
}

/**
 * Subject and plain-text body for sending the workbook. The CPA edits it in the
 * send modal and nothing goes out without the approval click. No question text,
 * amounts or account identifiers are quoted: those stay in the workbook.
 */
export function draftEmail(
  client: Pick<Client, "name" | "primary_contact_name">,
  questions: readonly OpenQuestion[],
  practiceName: string,
): EmailDraft {
  const items = exportableQuestions(questions);
  const periods = [...new Set(items.map((q) => q.period).filter((p): p is string => Boolean(p)))].sort();
  const latest = periods[periods.length - 1];
  const month = latest ? periodLabel(latest, { long: true }) : null;
  const fresh = items.filter((q) => !q.first_sent_at).length;
  const carried = items.length - fresh;
  const documents = items.filter((q) => q.category === "documents_needed").map((q) => q.question_no);

  const firstName = (client.primary_contact_name ?? "").trim().split(/\s+/)[0];
  const purpose = !month ? "" : periods.length > 1 ? ` to finish the books through ${month}` : ` to finish ${month}`;

  const lines: string[] = [];
  lines.push(firstName ? `Hi ${firstName},` : "Hello,");
  lines.push("");
  lines.push(
    `Attached ${items.length === 1 ? "is" : "are"} ${plural(items.length, "open item")} we need your help with${purpose}.`,
  );
  if (fresh > 0 && carried > 0) {
    lines.push(
      `${fresh === 1 ? "1 is" : `${fresh} are`} new. ${carried === 1 ? "1 was" : `${carried} were`} sent before and ${carried === 1 ? "is" : "are"} still open, so nothing is being asked twice.`,
    );
  } else if (carried > 0) {
    lines.push(
      items.length === 1
        ? "It was sent before and is still open."
        : "These were sent before and are still open. Nothing new has been added.",
    );
  }
  lines.push("");
  lines.push(
    "Please type your answers in the Client Response column and send the file back. If it is easier, reply to this email and refer to each item by its number.",
  );
  if (documents.length > 0) {
    lines.push("");
    lines.push(
      `${documents.length === 1 ? "Item" : "Items"} ${joinNumbers(documents)} ${documents.length === 1 ? "asks" : "ask"} for a document. You can attach ${documents.length === 1 ? "it" : "those"} to your reply.`,
    );
  }
  lines.push("");
  lines.push("Thank you,");
  lines.push(practiceName.trim() || "Zema Finance LLC");

  return {
    subject: scrub(`${client.name}: open items${month ? ` for ${month}` : ""}`),
    body: scrub(lines.join("\n")),
  };
}
