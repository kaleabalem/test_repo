import "server-only";

import { audit } from "@/lib/audit";
import type { SessionUser } from "@/lib/auth";
import type { Store } from "@/lib/db";
import type { ID, OpenQuestion, Period, QuestionCategory } from "@/lib/db/types";
import { clientSafe, noEmDash } from "@/lib/format";

/** Question numbers are per client and never reused, so a follow-up can say "item 7" and mean the same thing. */
export async function nextQuestionNo(store: Store, clientId: ID): Promise<number> {
  const existing = await store.list("open_questions", { where: { client_id: clientId } });
  return existing.reduce((max, q) => Math.max(max, q.question_no), 0) + 1;
}

export interface NewQuestion {
  entity_id: ID;
  audience: "client" | "internal";
  category: QuestionCategory;
  question_text: string;
  hold_item_ids: ID[];
  amount_cents: number | null;
  period: Period | null;
  /** CPA-only context. Stored, never exported, never emailed. */
  internal_context?: string | null;
}

/**
 * Create a question from one or more holds. Client questions start as drafts and
 * only reach the client through an export or email the CPA approves. Internal
 * questions never leave the app.
 */
export async function createQuestion(store: Store, user: SessionUser, input: NewQuestion): Promise<OpenQuestion> {
  const entity = await store.get("entities", input.entity_id);
  if (!entity) throw new Error("That entity could not be found.");
  const text = input.audience === "client" ? clientSafe(input.question_text).trim() : noEmDash(input.question_text).trim();
  if (!text) throw new Error("Write the question first.");

  const [question] = await store.insert("open_questions", [
    {
      client_id: entity.client_id,
      entity_id: entity.id,
      audience: input.audience,
      category: input.category,
      question_no: await nextQuestionNo(store, entity.client_id),
      question_text: text,
      internal_context: input.internal_context ? noEmDash(input.internal_context) : null,
      hold_item_ids: input.hold_item_ids,
      amount_cents: input.amount_cents,
      period: input.period,
      status: input.audience === "client" ? "draft" : "open",
      created_by: user.name,
    },
  ]);
  await audit(store, user, {
    action: "question.create",
    subject_type: "open_question",
    subject_id: question.id,
    client_id: entity.client_id,
    entity_id: entity.id,
    summary: `${input.audience === "client" ? "Client" : "Internal CPA"} question #${question.question_no} created from ${input.hold_item_ids.length} held ${input.hold_item_ids.length === 1 ? "line" : "lines"}`,
  });
  return question;
}
