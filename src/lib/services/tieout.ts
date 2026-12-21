import "server-only";

import { audit } from "@/lib/audit";
import type { SessionUser } from "@/lib/auth";
import type { Store } from "@/lib/db";
import type { AccountPeriod, HygieneKind, ID } from "@/lib/db/types";
import { classifyLine, toHoldDraft } from "@/lib/engine/classify";
import { runTieout, type TieoutCounts, type Waterfall } from "@/lib/engine/tieout";
import { formatUsd, maskAccount, periodLabel } from "@/lib/format";

import { clientSiblings, refreshCloseStatus } from "./close";

/** Alert kinds the tie-out produces and therefore replaces on each run. */
const TIEOUT_ALERT_KINDS: HygieneKind[] = [
  "duplicate_charge",
  "voided_but_cleared",
  "self_coded_ach",
  "card_payment_as_expense",
  "feed_error",
  "ocr_ambiguity",
];

export interface TieoutRun {
  accountPeriod: AccountPeriod;
  counts: TieoutCounts;
  waterfall: Waterfall;
  /** Holds created for statement lines that are missing from QBO. */
  newHolds: number;
  /** Earlier holds whose line has since reached QBO. */
  settledHolds: number;
  alerts: number;
}

/**
 * Run the statement-to-QBO tie-out for one account and month, and store the result.
 *
 * Matches and tie-out alerts are derived data: each run replaces them. Decisions
 * are not: an existing hold keeps its status and its CPA decision, and an alert
 * the CPA already acknowledged or resolved is not raised again.
 *
 * Every statement line missing from QBO gets a hold with a rules-based
 * suggestion. Nothing is posted and nothing is adjusted: whatever does not tie
 * is stored as the unexplained amount, to the cent.
 */
export async function runAccountTieout(store: Store, user: SessionUser, accountPeriodId: ID): Promise<TieoutRun> {
  const ap = await store.get("account_periods", accountPeriodId);
  if (!ap) throw new Error("That account and month could not be found.");
  const account = await store.get("accounts", ap.account_id);
  const entity = account ? await store.get("entities", account.entity_id) : null;
  if (!account || !entity) throw new Error("That account could not be found.");
  if (account.is_excluded || entity.is_excluded) {
    throw new Error("This account is excluded and is not reconciled here.");
  }
  // A verified month is closed. Re-running could record a non-zero unexplained amount on
  // a reconciliation that was verified at $0.00. Changes to a closed month are the drift
  // detector's job, and they are fixed in QBO, not here.
  if (ap.recon_status === "verified") {
    throw new Error("This month is reconciled and verified in QBO, so its tie-out is locked. Use \"Check closed months for changes\" to see whether QBO was edited afterwards.");
  }

  const [settingsRows, coa, rules, lines, periodTxns, uncleared] = await Promise.all([
    store.list("app_settings", { limit: 1 }),
    store.list("coa_accounts", { where: { entity_id: entity.id } }),
    store.list("standing_rules", { where: { entity_id: entity.id, is_active: true } }),
    store.list("statement_lines", { where: { account_id: account.id, period: ap.period }, orderBy: "line_no" }),
    store.list("qbo_transactions", { where: { account_id: account.id, period: ap.period } }),
    store.list("qbo_transactions", { where: { account_id: account.id, cleared_status: "uncleared" } }),
  ]);

  if (lines.length === 0 || ap.ending_balance_cents === null) {
    throw new Error("Upload the bank or card statement for this month first.");
  }
  if (ap.qbo_balance_cents === null) {
    throw new Error("Upload the QBO Transaction Detail export for this account first, so there is a QBO balance to tie to.");
  }

  // Outstanding items: earlier QBO lines that had not cleared when their month closed.
  const outstanding = uncleared.filter((t) => t.period < ap.period && !t.is_voided);
  const qboTxns = [...periodTxns, ...outstanding];

  const result = runTieout({
    account,
    accountPeriod: ap,
    statementLines: lines,
    qboTxns,
    coa,
    dateWindowDays: settingsRows[0]?.date_window_days ?? 3,
  });

  // ---- matches: derived, replaced on every run
  await store.remove("reconciliation_matches", { account_period_id: ap.id });
  if (result.matches.length > 0) await store.insert("reconciliation_matches", result.matches);

  // ---- alerts: replace the open ones, never re-raise what the CPA already handled
  const existingAlerts = await store.list("hygiene_alerts", {
    where: { account_id: account.id, period: ap.period, kind: TIEOUT_ALERT_KINDS },
  });
  const handled = new Set(existingAlerts.filter((a) => a.status !== "open").map((a) => `${a.kind}:${a.title}`));
  for (const a of existingAlerts.filter((x) => x.status === "open")) {
    await store.remove("hygiene_alerts", { id: a.id });
  }
  const freshAlerts = result.alerts.filter((a) => !handled.has(`${a.kind}:${a.title}`));
  if (freshAlerts.length > 0) await store.insert("hygiene_alerts", freshAlerts);

  // ---- holds: one per statement line missing from QBO
  const missing = new Set(
    result.matches.filter((m) => m.match_type === "unmatched_statement").map((m) => m.statement_line_id),
  );
  const existingHolds = await store.list("hold_items", { where: { account_id: account.id, period: ap.period } });
  const holdByLine = new Map(existingHolds.filter((h) => h.statement_line_id).map((h) => [h.statement_line_id!, h]));
  const siblings = await clientSiblings(store, entity.client_id);
  const ctx = { entity, account, rules, coa, siblings };

  const drafts = [];
  const ruleHits = new Map<ID, string>();
  for (const line of lines) {
    if (!missing.has(line.id) || holdByLine.has(line.id)) continue;
    const cls = classifyLine(line, ctx);
    drafts.push(toHoldDraft(line, ctx, cls, { period: ap.period, source: "rules" }));
    if (cls.matched_rule_id) {
      const prev = ruleHits.get(cls.matched_rule_id);
      if (!prev || line.posted_date > prev) ruleHits.set(cls.matched_rule_id, line.posted_date);
    }
  }
  if (drafts.length > 0) await store.insert("hold_items", drafts);
  for (const [ruleId, lastDate] of ruleHits) {
    const rule = rules.find((r) => r.id === ruleId);
    if (!rule) continue;
    const applied = drafts.filter((d) => d.matched_rule_id === ruleId).length;
    await store.update("standing_rules", ruleId, {
      times_applied: rule.times_applied + applied,
      last_applied_on: !rule.last_applied_on || lastDate > rule.last_applied_on ? lastDate : rule.last_applied_on,
    });
  }

  // A line that was on hold and now matches a QBO row has been posted since the last run.
  let settledHolds = 0;
  for (const hold of existingHolds) {
    if (!hold.statement_line_id || missing.has(hold.statement_line_id)) continue;
    if (hold.status === "approved" || hold.status === "batched") {
      await store.update("hold_items", hold.id, { status: "posted" });
      settledHolds += 1;
    } else if (hold.status === "open") {
      await store.update("hold_items", hold.id, { status: "dismissed" });
      settledHolds += 1;
    }
  }

  const now = new Date().toISOString();
  const updated = await store.update("account_periods", ap.id, {
    tieout_run_at: now,
    unexplained_cents: result.waterfall.unexplained_cents,
    updated_at: now,
  });
  await refreshCloseStatus(store, entity.id, ap.period);

  const u = result.waterfall.unexplained_cents ?? 0;
  await audit(store, user, {
    action: "tieout.run",
    subject_type: "account_period",
    subject_id: ap.id,
    client_id: entity.client_id,
    entity_id: entity.id,
    summary: `Tie-out for ${entity.short_name} ${account.name} ${maskAccount(account.account_mask)}, ${periodLabel(ap.period)}: ${result.counts.matched} matched, ${result.counts.missing_after_cutoff + result.counts.missing_before_cutoff} missing from QBO, ${result.counts.qbo_only} QBO only, unexplained ${formatUsd(u)}`,
    detail: { counts: result.counts, unexplained_cents: u, new_holds: drafts.length },
  });

  return {
    accountPeriod: updated,
    counts: result.counts,
    waterfall: result.waterfall,
    newHolds: drafts.length,
    settledHolds,
    alerts: freshAlerts.length,
  };
}
