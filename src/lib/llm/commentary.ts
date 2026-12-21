import "server-only";

import { z } from "zod";

import type { Store } from "@/lib/db";
import { checkBullet, figuresOf, rulesCommentary, type CommentaryInput } from "@/lib/engine/commentary";
import { formatUsd, noEmDash, periodLabel } from "@/lib/format";

import { callStructured, llmAvailable, type LlmScope } from "./client";
import { HOUSE_RULES } from "./prompts";

const Schema = z.object({
  bullets: z.array(z.string()).describe("Three to five bullets, one or two sentences each."),
});

export interface CommentaryResult {
  bullets: string[];
  source: "claude" | "rules";
  model: string | null;
  /** Why the rules-based commentary was used, when it was. */
  note: string | null;
}

/**
 * Draft the executive commentary for a monthly package. Claude writes it from the
 * figures the app supplies; the app then checks that every dollar amount in every
 * bullet is one of those figures. If the draft fails, or Claude is not configured,
 * the rules-based commentary is returned instead, so a package can always be built.
 */
export async function draftCommentary(
  store: Store,
  input: CommentaryInput,
  scope?: LlmScope,
): Promise<CommentaryResult> {
  const fallback = (note: string): CommentaryResult => ({
    bullets: rulesCommentary(input),
    source: "rules",
    model: null,
    note,
  });
  if (!llmAvailable()) return fallback("Claude is not configured, so this commentary was written by the rules engine.");

  const figures = figuresOf(input);
  const month = periodLabel(input.period, { long: true });
  const facts = [
    `Open questions for the client: ${input.open_client_questions}`,
    `Accounts not yet reconciled to $0.00: ${input.unreconciled_accounts}`,
    ...input.notes,
  ];

  try {
    const res = await callStructured(store, {
      task: "commentary",
      tier: "deep",
      effort: "medium",
      system: [{ text: HOUSE_RULES }],
      content: [
        {
          type: "text",
          text: `Write the executive commentary for ${input.entityName}'s ${month} financial package. The reader is the artist or their manager: smart, busy, not an accountant. They want to know what happened with the money this month, what changed, and whether anything needs their attention.

Write three to five bullets, one or two sentences each, in plain language. Lead with what matters most. If the figures are preliminary (open questions, unclassified amounts, accounts still being reconciled), say so plainly in one bullet.

Numbers: use only the dollar figures listed below, written exactly as shown or rounded to the whole dollar. Do not calculate anything new: no percentages, no ratios, no sums or differences that are not already on the list. The application checks every amount you write against this list and discards the draft if one does not match, so a bullet with no number is better than a bullet with a number you worked out yourself.

No em dashes. No account numbers. Do not give tax advice or predict future results.

Figures you may cite:
${figures.map((f) => `- ${f.label}: ${formatUsd(f.cents)}`).join("\n")}

Other facts:
${facts.map((f) => `- ${f}`).join("\n")}`,
        },
      ],
      schema: Schema,
      maxTokens: 4000,
      scope,
    });

    const bullets = res.data.bullets
      .map((b) => noEmDash(b).trim())
      .filter(Boolean)
      .slice(0, 5);
    const failed = bullets.map((b) => checkBullet(b, figures)).filter((c) => !c.ok);
    if (failed.length > 0) {
      return fallback(
        `Claude's draft cited ${failed
          .flatMap((f) => f.unverified)
          .slice(0, 3)
          .join(", ")}, which is not one of the package figures, so the rules-based commentary is shown instead.`,
      );
    }
    if (bullets.length < 3) return fallback("Claude returned fewer than three bullets, so the rules-based commentary is shown instead.");
    return { bullets, source: "claude", model: res.model, note: null };
  } catch (err) {
    return fallback(
      `Claude could not draft the commentary (${err instanceof Error ? err.message : "unknown error"}), so the rules-based commentary is shown instead.`,
    );
  }
}
