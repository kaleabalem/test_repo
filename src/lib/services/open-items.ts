import "server-only";

import { createHash } from "node:crypto";

import { audit } from "@/lib/audit";
import type { SessionUser } from "@/lib/auth";
import type { Store } from "@/lib/db";
import type {
  Account,
  AppSettings,
  Client,
  EmailLog,
  Entity,
  HoldItem,
  ID,
  OpenQuestion,
  Period,
  QuestionCategory,
  QuestionExport,
} from "@/lib/db/types";
import { QUESTION_CATEGORIES } from "@/lib/db/types";
import { invalidRecipients, parseRecipients, sendApprovedEmail } from "@/lib/email";
import {
  answerCitation,
  buildExportSheets,
  CATEGORY_LABEL,
  dateOf,
  EXPORTABLE_STATUSES,
  exportableQuestions,
  exportFileName,
  isAnswerCitation,
  matchAnswers,
  parseAnswers,
  scrub,
  type AnswerMatch,
  type MatchOutcome,
} from "@/lib/engine/open-items";
import { buildWorkbook, readWorkbook, XLSX_MIME } from "@/lib/excel";
import { formatDateUS, noEmDash, plural, todayISO, truncate } from "@/lib/format";

import { refreshCloseStatus } from "./close";
import { createQuestion } from "./questions";

/** A business rule said no (nothing to send, wrong client). Expected, so callers show the message without logging a stack. */
export class OpenItemsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpenItemsError";
  }
}

// ---------------------------------------------------------------- loading

export interface ClientOpenItems {
  client: Client;
  /** Every question of the client, client-facing and internal, by number. */
  questions: OpenQuestion[];
  /** Held lines linked to those questions. */
  holdsById: Map<ID, HoldItem>;
  entityById: Map<ID, Entity>;
  accountById: Map<ID, Account>;
}

async function loadSettings(store: Store): Promise<AppSettings> {
  const rows = await store.list("app_settings", { limit: 1 });
  if (rows[0]) return rows[0];
  const [created] = await store.insert("app_settings", [{}]);
  return created;
}

/** One client's questions with the held lines, entities and accounts they refer to. Never crosses clients. */
export async function loadClientOpenItems(store: Store, clientId: ID): Promise<ClientOpenItems> {
  const client = await store.get("clients", clientId);
  if (!client) throw new OpenItemsError("That client could not be found.");
  const [questions, entities] = await Promise.all([
    store.list("open_questions", { where: { client_id: clientId }, orderBy: "question_no" }),
    store.list("entities", { where: { client_id: clientId } }),
  ]);
  const holdIds = [...new Set(questions.flatMap((q) => q.hold_item_ids))];
  const holds = holdIds.length > 0 ? await store.list("hold_items", { where: { id: holdIds } }) : [];
  const accountIds = [...new Set(holds.map((h) => h.account_id))];
  const accounts = accountIds.length > 0 ? await store.list("accounts", { where: { id: accountIds } }) : [];
  return {
    client,
    questions,
    holdsById: new Map(holds.map((h) => [h.id, h])),
    entityById: new Map(entities.map((e) => [e.id, e])),
    accountById: new Map(accounts.map((a) => [a.id, a])),
  };
}

// ---------------------------------------------------------------- workbook

interface BuiltWorkbook {
  bytes: Uint8Array;
  fileName: string;
  /** The questions written to the workbook: client-facing, draft or open. */
  questions: OpenQuestion[];
}

async function buildClientWorkbook(data: ClientOpenItems, settings: AppSettings): Promise<BuiltWorkbook> {
  const lookups = { entities: data.entityById, accounts: data.accountById };
  const questions = exportableQuestions(data.questions, data.entityById);
  if (questions.length === 0) {
    throw new OpenItemsError(`${data.client.name} has no draft or open client items to send.`);
  }
  const asOf = todayISO(settings.timezone);
  const sheets = buildExportSheets({
    client: data.client,
    questions,
    holdsById: data.holdsById,
    lookups,
    asOf,
    timezone: settings.timezone,
  });
  const bytes = await buildWorkbook(sheets, { title: `${data.client.name} open items`, author: settings.practice_name });
  return { bytes, fileName: exportFileName(data.client, asOf), questions };
}

const numbers = (questions: OpenQuestion[]) => questions.map((q) => q.question_no);

export interface OpenItemsExport {
  bytes: Uint8Array;
  fileName: string;
  exportRow: QuestionExport;
  questions: OpenQuestion[];
}

/**
 * Build the client workbook and record the export. Nothing is marked as sent
 * here: a draft only becomes open when the email goes out (`sendOpenItems`) or
 * the CPA confirms a manual send (`markExportSent`).
 */
export async function exportOpenItems(store: Store, user: SessionUser, clientId: ID): Promise<OpenItemsExport> {
  const [data, settings] = await Promise.all([loadClientOpenItems(store, clientId), loadSettings(store)]);
  const built = await buildClientWorkbook(data, settings);
  const [exportRow] = await store.insert("question_exports", [
    {
      client_id: data.client.id,
      file_name: built.fileName,
      question_ids: built.questions.map((q) => q.id),
      created_by: user.name,
    },
  ]);
  const fresh = built.questions.filter((q) => !q.first_sent_at).length;
  await audit(store, user, {
    action: "question.export",
    subject_type: "question_export",
    subject_id: exportRow.id,
    client_id: data.client.id,
    summary: `Open items workbook ${built.fileName} built for ${data.client.name}: ${plural(built.questions.length, "item")} (${fresh} new, ${built.questions.length - fresh} sent before). Not marked as sent.`,
    detail: { question_nos: numbers(built.questions) },
  });
  return { ...built, exportRow };
}

/** Mark questions as sent. Internal notes are skipped whatever is passed in (Postgres enforces `internal_never_sent` too). */
async function stampSent(store: Store, questions: OpenQuestion[], exportId: ID, at: string): Promise<OpenQuestion[]> {
  const out: OpenQuestion[] = [];
  for (const q of questions) {
    if (q.audience !== "client" || !EXPORTABLE_STATUSES.includes(q.status)) continue;
    out.push(
      await store.update("open_questions", q.id, {
        status: "open",
        first_sent_at: q.first_sent_at ?? at,
        last_sent_at: at,
        times_sent: q.times_sent + 1,
        last_export_id: exportId,
      }),
    );
  }
  return out;
}

/**
 * The CPA confirms that a downloaded workbook was sent to the client outside
 * the app. Items in it that are still draft or open are marked as sent now.
 */
export async function markExportSent(
  store: Store,
  user: SessionUser,
  exportId: ID,
  sentTo: string | string[] = [],
): Promise<{ exportRow: QuestionExport; count: number }> {
  const row = await store.get("question_exports", exportId);
  if (!row) throw new Error("That export could not be found.");
  if (row.sent_at) throw new Error("This export is already marked as sent.");
  const recipients = parseRecipients(sentTo);
  const bad = invalidRecipients(recipients);
  if (bad.length > 0) throw new Error(`These addresses do not look right: ${bad.join(", ")}`);

  const questions = row.question_ids.length > 0 ? await store.list("open_questions", { where: { id: row.question_ids } }) : [];
  const now = new Date().toISOString();
  const stamped = await stampSent(
    store,
    questions.filter((q) => q.client_id === row.client_id),
    row.id,
    now,
  );
  if (stamped.length === 0) {
    throw new Error("Every item in this export has since been answered, superseded or closed, so there is nothing to mark as sent.");
  }
  const exportRow = await store.update("question_exports", row.id, { sent_at: now, sent_to: recipients });
  await audit(store, user, {
    action: "question.mark_sent",
    subject_type: "question_export",
    subject_id: row.id,
    client_id: row.client_id,
    summary: `${row.file_name} confirmed as sent to the client outside the app${recipients.length > 0 ? ` (${recipients.join(", ")})` : ""}: ${plural(stamped.length, "item")} marked as sent`,
    detail: { question_nos: numbers(stamped), sent_to: recipients },
  });
  return { exportRow, count: stamped.length };
}

// ---------------------------------------------------------------- email

export interface SendDraft {
  to: string | string[];
  cc?: string | string[];
  subject: string;
  body: string;
}

export interface SendResult {
  log: EmailLog;
  exportRow: QuestionExport;
  fileName: string;
  count: number;
}

/**
 * Send the open items workbook to the client. Called only from the explicit
 * "Approve and Send" click. The email goes through `sendApprovedEmail`, the one
 * place in the app that sends mail, with the approver's name on the log.
 *
 * If the provider reports a failure nothing is marked as sent and the error is
 * raised. Without an email provider the send is recorded as simulated.
 */
export async function sendOpenItems(store: Store, user: SessionUser, clientId: ID, draft: SendDraft): Promise<SendResult> {
  const to = parseRecipients(draft.to);
  const cc = parseRecipients(draft.cc).filter((e) => !to.includes(e));
  if (to.length === 0) throw new Error("Add at least one recipient.");
  const bad = invalidRecipients([...to, ...cc]);
  if (bad.length > 0) throw new Error(`These addresses do not look right: ${bad.join(", ")}`);
  if (!scrub(draft.subject).trim()) throw new Error("The email needs a subject.");
  if (!scrub(draft.body).trim()) throw new Error("The email needs a body.");

  const [data, settings] = await Promise.all([loadClientOpenItems(store, clientId), loadSettings(store)]);
  const built = await buildClientWorkbook(data, settings);
  const [exportRow] = await store.insert("question_exports", [
    {
      client_id: data.client.id,
      file_name: built.fileName,
      question_ids: built.questions.map((q) => q.id),
      created_by: user.name,
    },
  ]);

  const log = await sendApprovedEmail(store, user.name, {
    kind: "open_items",
    client_id: data.client.id,
    to,
    cc,
    subject: scrub(draft.subject),
    body: scrub(draft.body),
    attachments: [{ filename: built.fileName, content: built.bytes, contentType: XLSX_MIME }],
  });

  if (log.status === "failed") {
    await audit(store, user, {
      action: "email.send",
      subject_type: "email_log",
      subject_id: log.id,
      client_id: data.client.id,
      summary: `Open items email to ${log.to_emails.join(", ")} failed. Nothing was marked as sent. ${log.error ?? ""}`.trim(),
      detail: { status: log.status, export_id: exportRow.id, error: log.error },
    });
    throw new Error(
      `The email was not sent and no item was marked as sent. ${log.error ?? "The email provider reported a failure."}`,
    );
  }

  const stamped = await stampSent(store, built.questions, exportRow.id, log.sent_at);
  const sentExport = await store.update("question_exports", exportRow.id, { sent_at: log.sent_at, sent_to: log.to_emails });
  await audit(store, user, {
    action: "email.send",
    subject_type: "email_log",
    subject_id: log.id,
    client_id: data.client.id,
    summary: `Open items workbook ${built.fileName} ${log.status === "simulated" ? "recorded as a simulated send (no email provider configured)" : "emailed"} to ${log.to_emails.join(", ")}: ${plural(stamped.length, "item")} marked as sent`,
    detail: {
      status: log.status,
      provider: log.provider,
      export_id: exportRow.id,
      to: log.to_emails,
      cc: log.cc_emails,
      question_nos: numbers(stamped),
    },
  });
  return { log, exportRow: sentExport, fileName: built.fileName, count: stamped.length };
}

// ---------------------------------------------------------------- answers

type AnswerSource = "excel_import" | "manual";

interface AppliedAnswer {
  question: OpenQuestion;
  replaced: boolean;
  holdsReturned: number;
  /** "entity|period" pairs whose close facts changed. */
  touched: Set<string>;
}

async function refreshTouched(store: Store, touched: Iterable<string>): Promise<void> {
  for (const key of new Set(touched)) {
    const [entityId, period] = key.split("|");
    if (entityId && period) await refreshCloseStatus(store, entityId, period as Period);
  }
}

/**
 * Record a client's answer on a question and hand its held lines back to the
 * Hold Queue. A hold that was waiting on the client becomes `open` again with
 * the answer as its support (document evidence, medium confidence). Nothing
 * else on the hold changes and nothing is approved: the CPA still makes that
 * click in the Hold Queue.
 */
async function applyAnswer(
  store: Store,
  question: OpenQuestion,
  rawAnswer: string,
  source: AnswerSource,
  now: string,
  timezone: string,
): Promise<AppliedAnswer> {
  const answer = scrub(rawAnswer).trim();
  if (!answer) throw new Error(`Item #${question.question_no} needs an answer.`);
  const replaced = Boolean(question.client_answer?.trim());
  const updated = await store.update("open_questions", question.id, {
    client_answer: answer,
    answered_at: now,
    answer_source: source,
    status: "answered",
  });

  const citation = answerCitation(question.question_no, dateOf(now, timezone), answer);
  const touched = new Set<string>();
  let holdsReturned = 0;
  const holds = question.hold_item_ids.length > 0 ? await store.list("hold_items", { where: { id: question.hold_item_ids } }) : [];
  for (const hold of holds) {
    if (hold.entity_id !== question.entity_id) continue;
    if (hold.status === "client_question") {
      await store.update("hold_items", hold.id, {
        status: "open",
        evidence_type: "document",
        confidence: "medium",
        citation,
      });
      holdsReturned += 1;
      touched.add(`${hold.entity_id}|${hold.period}`);
    } else if (hold.status === "open" && isAnswerCitation(hold.citation, question.question_no)) {
      // A corrected answer: keep the support line on a still-undecided hold current.
      await store.update("hold_items", hold.id, { citation });
    }
  }
  if (question.period) touched.add(`${question.entity_id}|${question.period}`);
  return { question: updated, replaced, holdsReturned, touched };
}

function answerSummary(applied: AppliedAnswer, how: string): string {
  const { question, replaced, holdsReturned } = applied;
  const holds =
    holdsReturned > 0
      ? `: ${plural(holdsReturned, "held line")} returned to the Hold Queue with the answer as support`
      : "";
  return `Client answer ${replaced ? "replaced" : "recorded"} on item #${question.question_no} ${how}${holds}`;
}

export interface ImportPreview {
  file_name: string;
  /** SHA-256 of the uploaded file, kept in the audit trail. */
  sha256: string;
  sheet: string | null;
  title: string | null;
  matches: AnswerMatch[];
  counts: Record<MatchOutcome, number>;
  warnings: string[];
}

const sameName = (a: string, b: string) => a.replace(/\s+/g, " ").trim().toLowerCase() === b.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Read a returned workbook and work out what it would change. Nothing is
 * written: the CPA reviews the preview and then confirms with `importAnswers`.
 */
export async function previewImport(store: Store, clientId: ID, fileName: string, bytes: Uint8Array): Promise<ImportPreview> {
  const data = await loadClientOpenItems(store, clientId);
  let sheets;
  try {
    sheets = await readWorkbook(bytes);
  } catch {
    throw new Error("That file could not be read. Upload the .xlsx workbook the client sent back.");
  }
  const parsed = parseAnswers(sheets);
  if (!parsed.found) throw new Error(parsed.warnings[0]);

  const warnings = [...parsed.warnings];
  if (parsed.title && !sameName(parsed.title, scrub(data.client.name))) {
    // Question numbers are per client, so a workbook from another client must never be mapped here.
    const others = await store.list("clients");
    const other = others.find((c) => c.id !== data.client.id && sameName(parsed.title!, scrub(c.name)));
    if (other) {
      throw new Error(
        `This workbook is for ${other.name}, not ${data.client.name}. Switch to ${other.name} to import it.`,
      );
    }
    warnings.unshift(
      `The workbook is titled "${truncate(parsed.title, 60)}", not "${data.client.name}". Check that it is the right file before applying.`,
    );
  }
  if (parsed.answers.length === 0) warnings.push("No responses were found in the Client Response column.");

  const { matches, counts } = matchAnswers(parsed.answers, data.questions);
  return {
    file_name: fileName,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sheet: parsed.sheet,
    title: parsed.title,
    matches,
    counts,
    warnings,
  };
}

export interface AnswerInput {
  question_id: ID;
  answer: string;
}

export interface ImportResult {
  answered: number;
  replaced: number;
  holds_returned: number;
}

/**
 * Apply a mapping the CPA confirmed in the import preview. Every question must
 * be a client-facing question of this client that is still draft, open or
 * answered; anything else stops the whole import before a single row changes.
 */
export async function importAnswers(
  store: Store,
  user: SessionUser,
  clientId: ID,
  items: AnswerInput[],
  meta: { file_name?: string | null; sha256?: string | null } = {},
): Promise<ImportResult> {
  if (items.length === 0) throw new Error("Choose at least one answer to apply.");
  const ids = items.map((i) => i.question_id);
  if (new Set(ids).size !== ids.length) throw new Error("The same item appears twice in this import.");
  const [client, settings, rows] = await Promise.all([
    store.get("clients", clientId),
    loadSettings(store),
    store.list("open_questions", { where: { id: ids } }),
  ]);
  if (!client) throw new Error("That client could not be found.");
  const byId = new Map(rows.map((q) => [q.id, q]));
  for (const item of items) {
    const q = byId.get(item.question_id);
    if (!q || q.client_id !== clientId || q.audience !== "client") {
      throw new Error("One of these answers does not belong to a client item of this client. Nothing was applied.");
    }
    if (q.status === "superseded" || q.status === "closed") {
      throw new Error(`Item #${q.question_no} is ${q.status}. Nothing was applied.`);
    }
    if (!scrub(item.answer).trim()) throw new Error(`Item #${q.question_no} has an empty answer. Nothing was applied.`);
  }

  const file = meta.file_name ? scrub(meta.file_name) : "an uploaded workbook";
  const now = new Date().toISOString();
  const touched = new Set<string>();
  const result: ImportResult = { answered: 0, replaced: 0, holds_returned: 0 };
  for (const item of items) {
    const q = byId.get(item.question_id)!;
    const applied = await applyAnswer(store, q, item.answer, "excel_import", now, settings.timezone);
    applied.touched.forEach((t) => touched.add(t));
    result.answered += 1;
    if (applied.replaced) result.replaced += 1;
    result.holds_returned += applied.holdsReturned;
    await audit(store, user, {
      action: "question.answer",
      subject_type: "open_question",
      subject_id: q.id,
      client_id: q.client_id,
      entity_id: q.entity_id,
      summary: answerSummary(applied, `from ${file}`),
      detail: {
        source: "excel_import",
        file_name: meta.file_name ?? null,
        answer: applied.question.client_answer,
        previous_answer: q.client_answer,
        holds_returned: applied.holdsReturned,
      },
    });
  }
  await refreshTouched(store, touched);
  await audit(store, user, {
    action: "question.import",
    subject_type: "client",
    subject_id: client.id,
    client_id: client.id,
    summary: `Client responses imported from ${file} for ${client.name}: ${plural(result.answered, "answer")} applied${result.replaced > 0 ? ` (${result.replaced} replaced an earlier answer)` : ""}, ${plural(result.holds_returned, "held line")} returned to the Hold Queue`,
    detail: { file_name: meta.file_name ?? null, sha256: meta.sha256 ?? null, question_nos: items.map((i) => byId.get(i.question_id)!.question_no) },
  });
  return result;
}

/** Record an answer the client gave outside the workbook (a call, an email). Same hold handling as the import. */
export async function answerManually(store: Store, user: SessionUser, questionId: ID, answer: string): Promise<OpenQuestion> {
  const q = await store.get("open_questions", questionId);
  if (!q) throw new Error("That item could not be found.");
  if (q.audience !== "client") {
    throw new Error("Internal CPA notes are resolved with a note. They never carry a client answer.");
  }
  if (q.status === "superseded" || q.status === "closed") {
    throw new Error(`Item #${q.question_no} is ${q.status} and cannot be answered.`);
  }
  const settings = await loadSettings(store);
  const applied = await applyAnswer(store, q, answer, "manual", new Date().toISOString(), settings.timezone);
  await refreshTouched(store, applied.touched);
  await audit(store, user, {
    action: "question.answer",
    subject_type: "open_question",
    subject_id: q.id,
    client_id: q.client_id,
    entity_id: q.entity_id,
    summary: answerSummary(applied, "by hand"),
    detail: {
      source: "manual",
      answer: applied.question.client_answer,
      previous_answer: q.client_answer,
      holds_returned: applied.holdsReturned,
    },
  });
  return applied.question;
}

// ---------------------------------------------------------------- question upkeep

function cleanText(question: Pick<OpenQuestion, "audience">, text: string): string {
  return (question.audience === "client" ? scrub(text) : noEmDash(text)).trim();
}

/**
 * Replace a question with a new one (new wording, new number). The old one
 * becomes superseded and points at its replacement, so the already-asked memory
 * shows what happened. The replacement starts as a draft and keeps the same
 * held lines, amount and month.
 */
export async function supersedeQuestion(
  store: Store,
  user: SessionUser,
  questionId: ID,
  questionText: string,
): Promise<{ old: OpenQuestion; replacement: OpenQuestion }> {
  const old = await store.get("open_questions", questionId);
  if (!old) throw new Error("That item could not be found.");
  if (old.status !== "draft" && old.status !== "open") {
    throw new Error(`Item #${old.question_no} is ${old.status}. Only a draft or open item can be superseded.`);
  }
  const text = cleanText(old, questionText);
  if (!text) throw new Error("Write the new question first.");
  if (text === old.question_text.trim()) throw new Error("The new wording is the same as the old one. Change it, or edit the item instead.");

  const replacement = await createQuestion(store, user, {
    entity_id: old.entity_id,
    audience: old.audience,
    category: old.category,
    question_text: text,
    hold_item_ids: old.hold_item_ids,
    amount_cents: old.amount_cents,
    period: old.period,
    internal_context: old.internal_context,
  });
  const updated = await store.update("open_questions", old.id, { status: "superseded", superseded_by: replacement.id });
  await audit(store, user, {
    action: "question.supersede",
    subject_type: "open_question",
    subject_id: old.id,
    client_id: old.client_id,
    entity_id: old.entity_id,
    summary: `Item #${old.question_no} superseded by item #${replacement.question_no}`,
    detail: { superseded_by: replacement.id, old_text: old.question_text, new_text: replacement.question_text },
  });
  return { old: updated, replacement };
}

/**
 * Close a question without a client answer. A client question is closed when
 * it is no longer needed; an internal CPA note is resolved this way, with the
 * resolution kept in its CPA-only context. Held lines that were waiting on the
 * question go back to the Hold Queue as open, undecided.
 */
export async function closeQuestion(store: Store, user: SessionUser, questionId: ID, note = ""): Promise<OpenQuestion> {
  const q = await store.get("open_questions", questionId);
  if (!q) throw new Error("That item could not be found.");
  if (q.status !== "draft" && q.status !== "open") {
    throw new Error(`Item #${q.question_no} is already ${q.status}.`);
  }
  const internal = q.audience === "internal";
  const cleanNote = noEmDash(note).trim();
  if (internal && !cleanNote) throw new Error("Write a short resolution note so the reasoning is on file.");

  const settings = await loadSettings(store);
  const today = todayISO(settings.timezone);
  const stamp = `${internal ? "Resolved" : "Closed"} ${formatDateUS(today)} by ${user.name}${cleanNote ? `: ${cleanNote}` : "."}`;
  const updated = await store.update("open_questions", q.id, {
    status: "closed",
    internal_context: [q.internal_context?.trim(), stamp].filter(Boolean).join("\n"),
  });

  const waiting = internal ? "internal_question" : "client_question";
  const touched = new Set<string>();
  let holdsReturned = 0;
  const holds = q.hold_item_ids.length > 0 ? await store.list("hold_items", { where: { id: q.hold_item_ids } }) : [];
  for (const hold of holds) {
    if (hold.entity_id !== q.entity_id || hold.status !== waiting) continue;
    await store.update("hold_items", hold.id, {
      status: "open",
      ...(internal
        ? { citation: `Internal CPA note #${q.question_no} resolved on ${formatDateUS(today)}: "${truncate(cleanNote.replace(/\s+/g, " "), 180)}"` }
        : {}),
    });
    holdsReturned += 1;
    touched.add(`${hold.entity_id}|${hold.period}`);
  }
  if (q.period) touched.add(`${q.entity_id}|${q.period}`);
  await refreshTouched(store, touched);

  await audit(store, user, {
    action: "question.close",
    subject_type: "open_question",
    subject_id: q.id,
    client_id: q.client_id,
    entity_id: q.entity_id,
    summary: `${internal ? "Internal CPA note" : "Client item"} #${q.question_no} ${internal ? "resolved" : "closed without an answer"}${holdsReturned > 0 ? `: ${plural(holdsReturned, "held line")} returned to the Hold Queue` : ""}`,
    detail: { note: cleanNote || null, holds_returned: holdsReturned },
  });
  return updated;
}

/** Edit the wording (and optionally the category) of a draft or open question. */
export async function updateQuestionText(
  store: Store,
  user: SessionUser,
  questionId: ID,
  questionText: string,
  category?: QuestionCategory,
): Promise<OpenQuestion> {
  const q = await store.get("open_questions", questionId);
  if (!q) throw new Error("That item could not be found.");
  if (q.status !== "draft" && q.status !== "open") {
    throw new Error(`Item #${q.question_no} is ${q.status} and can no longer be edited.`);
  }
  const text = cleanText(q, questionText);
  if (!text) throw new Error("The question cannot be empty.");
  if (category && !QUESTION_CATEGORIES.includes(category)) throw new Error("That is not a valid category.");
  const nextCategory = category ?? q.category;
  if (text === q.question_text && nextCategory === q.category) return q;

  const updated = await store.update("open_questions", q.id, { question_text: text, category: nextCategory });
  const changes = [
    text !== q.question_text ? "wording edited" : null,
    nextCategory !== q.category ? `moved to ${CATEGORY_LABEL[nextCategory]}` : null,
  ].filter(Boolean);
  await audit(store, user, {
    action: "question.update",
    subject_type: "open_question",
    subject_id: q.id,
    client_id: q.client_id,
    entity_id: q.entity_id,
    summary: `${q.audience === "client" ? "Client item" : "Internal CPA note"} #${q.question_no}: ${changes.join(", ")}${q.audience === "client" && q.times_sent > 0 ? ". The client has the earlier wording until the next send." : ""}`,
    detail: { old_text: q.question_text, new_text: text, old_category: q.category, new_category: nextCategory },
  });
  return updated;
}
