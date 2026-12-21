"use server";

import { runAction, type ActionResult } from "@/lib/action";
import type { ID, QuestionCategory } from "@/lib/db/types";
import { emailProviderLabel } from "@/lib/email";
import { formatTimestamp, plural } from "@/lib/format";
import {
  answerManually,
  closeQuestion,
  importAnswers,
  markExportSent,
  previewImport,
  sendOpenItems,
  supersedeQuestion,
  updateQuestionText,
  type AnswerInput,
  type ImportPreview,
} from "@/lib/services/open-items";

import type { SendReceipt } from "./types";

const MAX_IMPORT_BYTES = 10 * 1024 * 1024;

const text = (v: unknown) => (typeof v === "string" ? v : "");

/** Read a workbook the client sent back and show what it would change. Writes nothing. */
export async function previewImportAction(formData: FormData): Promise<ActionResult<ImportPreview>> {
  return runAction(async ({ store }) => {
    const clientId = text(formData.get("clientId"));
    const file = formData.get("file");
    if (!clientId) throw new Error("Choose a client first.");
    if (!(file instanceof File) || file.size === 0) throw new Error("Choose the .xlsx file the client sent back.");
    if (!/\.xlsx$/i.test(file.name)) throw new Error("Only .xlsx workbooks can be imported. Ask the client to send the Excel file back as it is.");
    if (file.size > MAX_IMPORT_BYTES) throw new Error("That file is larger than 10 MB, which is too big for an open items workbook.");
    const preview = await previewImport(store, clientId, file.name, new Uint8Array(await file.arrayBuffer()));
    return { data: preview };
  });
}

/** Apply the answers the CPA ticked in the import preview. */
export async function applyImportAction(input: {
  clientId: ID;
  fileName: string;
  sha256: string;
  items: AnswerInput[];
}): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const items = (Array.isArray(input.items) ? input.items : []).map((i) => ({
      question_id: text(i?.question_id),
      answer: text(i?.answer),
    }));
    const res = await importAnswers(store, user, text(input.clientId), items, {
      file_name: text(input.fileName) || null,
      sha256: text(input.sha256) || null,
    });
    const holds =
      res.holds_returned > 0
        ? ` ${plural(res.holds_returned, "held line")} ${res.holds_returned === 1 ? "is" : "are"} back in the Hold Queue with the answer as support.`
        : "";
    return { message: `${plural(res.answered, "answer")} applied.${holds}` };
  });
}

/** The explicit approval click: send the open items workbook to the client. */
export async function sendOpenItemsAction(input: {
  clientId: ID;
  to: string;
  cc: string;
  subject: string;
  body: string;
}): Promise<ActionResult<SendReceipt>> {
  return runAction(async ({ store, user }) => {
    const res = await sendOpenItems(store, user, text(input.clientId), {
      to: text(input.to),
      cc: text(input.cc),
      subject: text(input.subject),
      body: text(input.body),
    });
    const settings = (await store.list("app_settings", { limit: 1 }))[0];
    const simulated = res.log.status === "simulated";
    return {
      message: simulated
        ? `Recorded as a simulated send. ${plural(res.count, "item")} marked as sent.`
        : `Sent to ${res.log.to_emails.join(", ")}. ${plural(res.count, "item")} marked as sent.`,
      data: {
        status: simulated ? "simulated" : "sent",
        provider: emailProviderLabel(),
        sentAt: formatTimestamp(res.log.sent_at, settings?.timezone),
        to: res.log.to_emails,
        cc: res.log.cc_emails,
        count: res.count,
        fileName: res.fileName,
      },
    };
  });
}

/** The CPA confirms a downloaded workbook was sent to the client outside the app. */
export async function markExportSentAction(input: { exportId: ID; sentTo: string }): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const res = await markExportSent(store, user, text(input.exportId), text(input.sentTo));
    return { message: `${res.exportRow.file_name} marked as sent. ${plural(res.count, "item")} now open with the client.` };
  });
}

export async function answerQuestionAction(input: { questionId: ID; answer: string }): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const q = await answerManually(store, user, text(input.questionId), text(input.answer));
    return { message: `Item #${q.question_no} marked as answered.` };
  });
}

export async function supersedeQuestionAction(input: { questionId: ID; text: string }): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const { old, replacement } = await supersedeQuestion(store, user, text(input.questionId), text(input.text));
    return { message: `Item #${old.question_no} superseded by new item #${replacement.question_no}.` };
  });
}

export async function closeQuestionAction(input: { questionId: ID; note: string }): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const q = await closeQuestion(store, user, text(input.questionId), text(input.note));
    return { message: q.audience === "internal" ? `Internal note #${q.question_no} resolved.` : `Item #${q.question_no} closed.` };
  });
}

export async function updateQuestionAction(input: {
  questionId: ID;
  text: string;
  category?: QuestionCategory;
}): Promise<ActionResult> {
  return runAction(async ({ store, user }) => {
    const q = await updateQuestionText(store, user, text(input.questionId), text(input.text), input.category);
    return { message: `Item #${q.question_no} updated.` };
  });
}
