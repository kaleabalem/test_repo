import "server-only";

import { z } from "zod";

import type { Store } from "@/lib/db";
import type { Account, CoaAccount, Entity, ID, StandingRule } from "@/lib/db/types";
import { QUESTION_CATEGORIES } from "@/lib/db/types";
import {
  enforceGuardrails,
  type ClassifiableLine,
  type Classification,
  type ClassifyContext,
} from "@/lib/engine/classify";
import { buildMemo, UNCLASSIFIED } from "@/lib/engine/rules";

import { callStructured, type LlmScope } from "./client";
import { entityContext, HOUSE_RULES } from "./prompts";

/** Something that can back a classification. Only what is listed here may be cited. */
export interface Evidence {
  type: "document" | "qbo_memo" | "client_answer";
  /** How to cite it, e.g. "Invoice Meridian-Stagecraft-4471.pdf" or "Client answer to item 3". */
  ref: string;
  text: string;
}

export interface ClaudeLine {
  line: ClassifiableLine;
  /** What the deterministic classifier already concluded. Claude may improve on it, within the guardrails. */
  base: Classification;
  evidence: Evidence[];
}

const ResultSchema = z.object({
  results: z.array(
    z.object({
      line_id: z.string(),
      qbo_account: z.string().describe(`Exact name from the chart of accounts, or "${UNCLASSIFIED}".`),
      event: z.string().describe("Show, tour, project, or GENERAL."),
      bucket: z.string().describe("Short upper-case grouping, e.g. TRAVEL."),
      payee: z.string().describe("Clean vendor or payer name."),
      detail: z.string().describe("What it was for, a few words."),
      confidence: z.enum(["high", "medium", "low"]),
      evidence_type: z.enum(["document", "qbo_memo", "payee_only", "none"]),
      citation: z.string().nullable().describe("The ref of the evidence relied on, quoted exactly, or null."),
      hold_reason: z.string().nullable().describe("Why the CPA should look at this, or null if nothing needs attention."),
      draft_question: z.string().nullable().describe("One sentence for the client or CPA when support is missing, else null."),
      question_audience: z.enum(["client", "internal"]).nullable(),
      question_category: z.enum(QUESTION_CATEGORIES).nullable(),
    }),
  ),
});

const TASK = `Classify each bank or card line below for this entity.

For every line return the QBO account, the four memo parts, and an honest evidence label:
- "document": one of the line's listed evidence items of type document or client_answer supports the category. Put that item's ref in citation.
- "qbo_memo": the line's existing QBO memo supports it. Put the qbo_memo ref in citation.
- "payee_only": you recognize the merchant but nothing else supports the category. Confidence is at most medium, usually low.
- "none": nothing supports a category. Use the account "${UNCLASSIFIED}" and write a draft_question.

Only cite evidence that is listed under that line. If a line has no evidence items, the label can only be payee_only or none.

The "screening" field is what the rules engine already found (flags such as label_advance, possible_intercompany, over_stop_threshold, personal, tax). Respect those flags: they exist because those items need the CPA. You can still refine the payee, detail and question wording.

Questions go to the client unless they need professional judgment (tax treatment, agreement terms, intercompany pairing), which go to "internal". Keep each question to one sentence with the amount, date and payee.

Return one result per line, using the same line_id.`;

export interface ClassifyBatchInput {
  entity: Entity;
  account: Account;
  coa: CoaAccount[];
  rules: StandingRule[];
  lines: ClaudeLine[];
  scope?: LlmScope;
}

/**
 * Classify a batch of lines with Claude. Lines already matched by a standing rule
 * should not be sent here. Every result is passed back through the guardrails, so
 * a model answer can never exceed what the evidence supports.
 */
export async function classifyBatchWithClaude(
  store: Store,
  input: ClassifyBatchInput,
): Promise<Map<ID, { classification: Classification; model: string }>> {
  const { entity, account, coa, rules, lines } = input;
  const out = new Map<ID, { classification: Classification; model: string }>();
  if (lines.length === 0) return out;

  const payload = lines.map(({ line, base, evidence }) => ({
    line_id: line.id,
    date: line.posted_date,
    amount: (line.amount_cents / 100).toFixed(2),
    direction: line.amount_cents >= 0 ? "money in" : "money out",
    bank_text: line.description,
    screening: {
      suggested_account: base.category,
      flags: base.guardrail_flags,
      note: base.hold_reason,
    },
    evidence: evidence.map((e) => ({ type: e.type, ref: e.ref, text: e.text.slice(0, 1200) })),
  }));

  const res = await callStructured(store, {
    task: "categorize",
    tier: "fast",
    effort: "medium",
    system: [{ text: HOUSE_RULES }, { text: entityContext(entity, coa, rules), cache: true }],
    content: [
      {
        type: "text",
        text: `${TASK}\n\nAccount: ${account.name} ...${account.account_mask} (${account.account_type})\n\nLines:\n${JSON.stringify(payload, null, 1)}`,
      },
    ],
    schema: ResultSchema,
    scope: input.scope,
  });

  const byId = new Map(lines.map((l) => [l.line.id, l]));
  const ctx: ClassifyContext = { entity, account, coa, rules };
  for (const r of res.data.results) {
    const src = byId.get(r.line_id);
    if (!src) continue; // the model invented an id: ignore it
    const refs = new Map(src.evidence.map((e) => [e.ref, e]));
    const cited = r.citation ? refs.get(r.citation) : undefined;

    // Evidence must be something that was actually supplied for this line.
    let evidenceType = r.evidence_type;
    let citation = r.citation;
    if (evidenceType === "document" && !(cited && cited.type !== "qbo_memo")) evidenceType = "payee_only";
    if (evidenceType === "qbo_memo" && !(cited && cited.type === "qbo_memo")) evidenceType = "payee_only";
    if (evidenceType === "payee_only") citation = `Merchant name only: "${src.line.description}"`;
    if (r.qbo_account === UNCLASSIFIED) evidenceType = "none";

    const proposed: Classification = {
      ...src.base,
      category: r.qbo_account,
      event: r.event || "GENERAL",
      bucket: r.bucket,
      payee: r.payee,
      memo: buildMemo({
        event: r.event || "GENERAL",
        bucket: r.bucket,
        payee: r.payee,
        detail: r.detail,
        bankText: src.line.description,
      }),
      confidence: r.confidence,
      evidence_type: evidenceType,
      citation: evidenceType === "none" ? null : citation,
      hold_reason: r.hold_reason ?? src.base.hold_reason,
      draft_question: r.draft_question ?? src.base.draft_question,
      question_audience: r.question_audience ?? src.base.question_audience,
      question_category: r.question_category ?? src.base.question_category,
      // Screening flags are never dropped by the model.
      guardrail_flags: src.base.guardrail_flags,
      matched_rule_id: null,
      lane: "hold",
    };
    // A flagged line keeps its hold no matter how confident the model is.
    if (src.base.guardrail_flags.length > 0 && proposed.confidence === "high") proposed.confidence = "medium";
    if (src.base.guardrail_flags.length > 0 && !proposed.hold_reason) proposed.hold_reason = src.base.hold_reason;

    out.set(r.line_id, { classification: enforceGuardrails(proposed, src.line, ctx), model: res.model });
  }
  return out;
}
