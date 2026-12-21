import type { Metadata } from "next";
import Link from "next/link";

import { PageHeader } from "@/components/app/page-header";
import { Callout } from "@/components/app/pill";
import { Button } from "@/components/ui/button";
import { loadWorkspace } from "@/lib/data";
import { db } from "@/lib/db";
import { periodLabel } from "@/lib/format";
import { llmAvailable } from "@/lib/llm/client";
import { loadHoldQueue } from "@/lib/services/holds";

import { parseStatusFilter } from "./hold-logic";
import { HoldQueue } from "./hold-queue";

export const metadata: Metadata = { title: "Hold Queue" };

const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function HoldsPage({
  searchParams,
}: {
  searchParams: Promise<{ account?: string | string[]; period?: string | string[]; status?: string | string[]; entity?: string | string[]; hold?: string | string[] }>;
}) {
  const sp = await searchParams;
  const ws = await loadWorkspace();
  const wantedPeriod = first(sp.period);
  const period = wantedPeriod && PERIOD.test(wantedPeriod) ? wantedPeriod : ws.scope.period;

  const store = await db();
  // Excluded entities and accounts are left out: their lines are never swept into the queue or its totals.
  const data = await loadHoldQueue(store, {
    entities: ws.includedEntities,
    accounts: ws.includedAccounts,
    clientById: ws.registry.clientById,
    period,
  });

  const account = data.accounts.find((a) => a.id === first(sp.account)) ?? null;
  const entity = data.entities.find((e) => e.id === (account?.entity_id ?? first(sp.entity))) ?? null;
  // A link from the tie-out can name one hold: open the queue on it, whatever its status.
  const wantedHold = data.holds.find((h) => h.id === first(sp.hold)) ?? null;
  const status = parseStatusFilter(first(sp.status)) ?? (wantedHold ? (parseStatusFilter(wantedHold.status) ?? "all") : "open");
  const open = data.holds.filter((h) => h.status === "open").length;

  return (
    <>
      <PageHeader
        eyebrow={periodLabel(period, { long: true })}
        title="Hold Queue"
        description={
          open === 0
            ? "No line is waiting for a decision. Lines land here when a statement line has no match in QBO or no supported category."
            : `${open} ${open === 1 ? "line needs" : "lines need"} your decision. Classify and approve each one, save a standing rule, or route it to a question. Approving only queues a line for a Claude for Chrome batch: nothing posts to QBO from this page.`
        }
        actions={
          <>
            <Button asChild variant="outline" size="sm">
              <Link href="/rules">Standing Rules</Link>
            </Button>
            <Button asChild variant="outline" size="sm">
              <Link href="/open-items">Open Items</Link>
            </Button>
          </>
        }
      />
      {period !== ws.scope.period ? (
        <Callout tone="idle" className="mb-4" title={`Showing ${periodLabel(period, { long: true })}`}>
          The top bar is set to {periodLabel(ws.scope.period, { long: true })}. This link opened another month.{" "}
          <Link href="/holds" className="font-medium underline underline-offset-2">
            Show {periodLabel(ws.scope.period, { long: true })}
          </Link>
        </Callout>
      ) : null}
      <HoldQueue
        // Filters start over when the month or the link's filters change.
        key={`${period}:${account?.id ?? ""}:${entity?.id ?? ""}:${status}:${wantedHold?.id ?? ""}`}
        holds={data.holds}
        entities={data.entities}
        accounts={data.accounts}
        period={period}
        initial={{ entity: entity?.id ?? null, account: account?.id ?? null, status, hold: wantedHold?.id ?? null }}
        llmReady={llmAvailable()}
      />
    </>
  );
}
