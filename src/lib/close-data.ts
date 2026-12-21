import "server-only";

import { cache } from "react";

import { loadWorkspace, type Workspace } from "@/lib/data";
import { db } from "@/lib/db";
import type {
  AccountPeriod,
  ClosePeriod,
  HoldItem,
  HygieneAlert,
  OpenQuestion,
  QboActionBatch,
} from "@/lib/db/types";
import { buildBlockers, HOLD_PENDING, type Blocker } from "@/lib/engine/close";
import { todayISO } from "@/lib/format";

export interface CloseSnapshot {
  ws: Workspace;
  today: string;
  /** Every month, for the matrix. */
  accountPeriods: AccountPeriod[];
  closePeriods: ClosePeriod[];
  /** Holds and batches for the month in scope. */
  holds: HoldItem[];
  batches: QboActionBatch[];
  questions: OpenQuestion[];
  /** Open hygiene alerts. */
  alerts: HygieneAlert[];
  /** Everything between today and a finished close for the month in scope, most urgent first. */
  blockers: Blocker[];
  counts: {
    blockers: number;
    holds: number;
    batches: number;
    questions: number;
  };
}

/**
 * The state of the close for the client and month in scope. Loaded once per
 * request and shared by the layout (navigation counts, command palette), the
 * Today view, the tracker and the digest.
 */
export const loadCloseSnapshot = cache(async (): Promise<CloseSnapshot> => {
  const ws = await loadWorkspace();
  const store = await db();
  const entityIds = ws.entityIds;
  const clientIds = ws.clients.map((c) => c.id);
  const period = ws.scope.period;

  const [accountPeriods, closePeriods, holds, batches, questions, alerts] = await Promise.all([
    store.list("account_periods", { where: { entity_id: entityIds } }),
    store.list("close_periods", { where: { entity_id: entityIds } }),
    store.list("hold_items", { where: { entity_id: entityIds, period } }),
    store.list("qbo_action_batches", { where: { entity_id: entityIds, period } }),
    store.list("open_questions", { where: { client_id: clientIds } }),
    store.list("hygiene_alerts", { where: { entity_id: entityIds, status: "open" } }),
  ]);

  const today = todayISO(ws.settings.timezone);
  const blockers = buildBlockers({
    today,
    periods: [period],
    clients: ws.clients,
    entities: ws.includedEntities,
    accounts: ws.includedAccounts,
    accountPeriods,
    closePeriods,
    holds,
    batches,
    questions,
    alerts,
    unansweredDays: ws.settings.unanswered_days,
  });

  return {
    ws,
    today,
    accountPeriods,
    closePeriods,
    holds,
    batches,
    questions,
    alerts,
    blockers,
    counts: {
      blockers: blockers.filter((b) => b.severity !== "info").length,
      holds: holds.filter((h) => HOLD_PENDING.includes(h.status)).length,
      batches: batches.filter((b) => b.status === "approved" || b.status === "in_progress").length,
      questions: questions.filter((q) => q.audience === "client" && (q.status === "open" || q.status === "draft")).length,
    },
  };
});
