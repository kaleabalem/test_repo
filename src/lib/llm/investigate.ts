import "server-only";

import { z } from "zod";

import type { Store } from "@/lib/db";
import type { Account, Entity } from "@/lib/db/types";
import type { Waterfall } from "@/lib/engine/tieout";
import { formatUsd, noEmDash } from "@/lib/format";

import { callStructured, type LlmScope } from "./client";
import { HOUSE_RULES } from "./prompts";

const Schema = z.object({
  hypotheses: z.array(
    z.object({
      title: z.string().describe("Short name for the possible cause."),
      reasoning: z.string().describe("Why the evidence points here, citing refs."),
      refs: z.array(z.string()).describe("Refs of the rows this rests on, copied exactly from the input."),
      check: z.string().describe("The specific thing the CPA should look at in QBO or on the statement to confirm or rule this out."),
      would_explain: z.string().nullable().describe("Dollar amount this would account for, plain decimal, or null if unknown."),
    }),
  ),
  cannot_tell: z.string().describe("What information is missing, if the evidence does not point anywhere. Empty otherwise."),
});

export interface InvestigationRow {
  ref: string;
  side: "statement" | "qbo";
  date: string;
  amount_cents: number;
  text: string;
  note?: string | null;
}

export interface Hypothesis {
  title: string;
  reasoning: string;
  refs: string[];
  check: string;
  would_explain_cents: number | null;
}

export interface Investigation {
  hypotheses: Hypothesis[];
  cannot_tell: string;
  model: string;
}

/**
 * Ask Claude where an unexplained tie-out variance might come from. The result is
 * a list of leads for the CPA to check, each citing rows that exist in the input.
 * It never changes the variance and never proposes an entry to absorb it.
 */
export async function investigateVariance(
  store: Store,
  input: {
    entity: Entity;
    account: Account;
    waterfall: Waterfall;
    rows: InvestigationRow[];
    alerts: string[];
  },
  scope?: LlmScope,
): Promise<Investigation> {
  const { waterfall: w, rows } = input;
  const known = new Set(rows.map((r) => r.ref));

  const res = await callStructured(store, {
    task: "tieout_explain",
    tier: "deep",
    effort: "high",
    system: [{ text: HOUSE_RULES }],
    content: [
      {
        type: "text",
        text: `A bank-to-QBO tie-out for ${input.entity.name}, account ${input.account.name} ...${input.account.account_mask}, has a variance that the matched and unmatched items do not fully explain.

Statement ending balance: ${formatUsd(w.statement_ending_cents)}
QBO register balance at the same date: ${formatUsd(w.qbo_balance_cents)}
Difference: ${formatUsd(w.difference_cents)}
Explained by identified items: ${formatUsd(w.explained_cents)}
Still unexplained: ${formatUsd(w.unexplained_cents)}
Statement's own lines vs its printed balances: ${w.statement_foot_variance_cents === 0 ? "they foot" : `off by ${formatUsd(w.statement_foot_variance_cents)}`}

Identified items and nearby rows (ref, side, date, amount, text):
${rows.map((r) => `${r.ref} | ${r.side} | ${r.date} | ${formatUsd(r.amount_cents)} | ${r.text}${r.note ? ` | ${r.note}` : ""}`).join("\n")}

Alerts already raised:
${input.alerts.length ? input.alerts.map((a) => `- ${a}`).join("\n") : "- none"}

Suggest up to four places the unexplained amount could be coming from, most likely first. Useful leads look like: a transposed amount, a row dated just outside the statement period, a change to an already-reconciled prior month, an opening balance that does not match the prior statement, a duplicate, a void that still cleared, or a transfer recorded on one side only.

These are leads for a CPA to check, not conclusions. Each one must rest on rows in the list above: put their refs in refs. If the evidence does not point anywhere, return no hypotheses and say in cannot_tell what you would need to see. Do not suggest an adjusting or plug entry to make the difference go away; the goal is to find the real cause.`,
      },
    ],
    schema: Schema,
    maxTokens: 8000,
    scope,
  });

  return {
    hypotheses: res.data.hypotheses
      // A lead that cites nothing real is not a lead.
      .map((h) => ({ ...h, refs: h.refs.filter((r) => known.has(r)) }))
      .filter((h) => h.refs.length > 0)
      .slice(0, 4)
      .map((h) => ({
        title: noEmDash(h.title),
        reasoning: noEmDash(h.reasoning),
        refs: h.refs,
        check: noEmDash(h.check),
        would_explain_cents: h.would_explain ? Math.round(Number(h.would_explain.replace(/[^0-9.-]/g, "")) * 100) || null : null,
      })),
    cannot_tell: noEmDash(res.data.cannot_tell),
    model: res.model,
  };
}
