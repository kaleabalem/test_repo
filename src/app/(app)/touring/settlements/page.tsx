import { Music2 } from "lucide-react";
import type { Metadata } from "next";

import { Money } from "@/components/app/money";
import { EmptyState, PageHeader, Section, StatCard } from "@/components/app/page-header";
import { db } from "@/lib/db";
import type { ShowSettlement } from "@/lib/db/types";
import { sumDeductions } from "@/lib/engine/music";
import { addDays, formatMoney, plural } from "@/lib/format";
import { llmAvailable } from "@/lib/llm/client";
import { loadDepositOptions } from "@/lib/services/touring";

import { ModulesOff } from "../_components/modules-off";
import { loadTouringScope } from "../_lib/scope";
import { AddSettlementButton } from "./settlement-dialog";
import { SettlementTable } from "./settlement-table";
import type { EntityOption, SettlementView } from "./types";

export const metadata: Metadata = { title: "Show Settlements" };

/** Totals are kept per currency. Two currencies are never added together. */
function byCurrency(rows: { currency: string; cents: number }[]): [string, number][] {
  const totals = new Map<string, number>();
  for (const r of rows) totals.set(r.currency, (totals.get(r.currency) ?? 0) + r.cents);
  return [...totals.entries()].sort(([a], [b]) => a.localeCompare(b));
}

function Totals({ totals }: { totals: [string, number][] }) {
  if (totals.length === 0) return <Money cents={0} symbol />;
  if (totals.length === 1) return <Money cents={totals[0][1]} symbol currency={totals[0][0]} />;
  return (
    <span className="grid gap-0.5 text-base">
      {totals.map(([currency, cents]) => (
        <span key={currency}>
          <span className="mr-1.5 text-xs font-medium text-muted-foreground">{currency}</span>
          <Money cents={cents} />
        </span>
      ))}
    </span>
  );
}

function summarize(rows: ShowSettlement[]) {
  const matched = rows.filter((s) => s.matched_deposit_cents !== null);
  const open = rows.filter((s) => s.status === "variance" && s.variance_cents);
  const short = open.filter((s) => (s.variance_cents ?? 0) < 0);
  const over = open.filter((s) => (s.variance_cents ?? 0) > 0);
  const abs = (list: ShowSettlement[]) => byCurrency(list.map((s) => ({ currency: s.currency, cents: Math.abs(s.variance_cents ?? 0) })));
  const say = (list: ShowSettlement[], word: string) =>
    list.length === 0
      ? null
      : `${list.length} ${word} (${abs(list)
          .map(([currency, cents]) => formatMoney(cents, { symbol: true, currency }))
          .join(", ")})`;
  return {
    count: rows.length,
    matchedCount: matched.length,
    awaitingDeposit: rows.filter((s) => s.status === "awaiting_deposit").length,
    awaitingSettlement: rows.filter((s) => s.status === "awaiting_settlement").length,
    resolved: rows.filter((s) => s.status === "resolved").length,
    net: byCurrency(rows.map((s) => ({ currency: s.currency, cents: s.net_per_settlement_cents }))),
    deposits: byCurrency(matched.map((s) => ({ currency: s.currency, cents: s.matched_deposit_cents ?? 0 }))),
    // Shortfalls and overages are added as absolute amounts so one never hides the other.
    openVariance: abs(open),
    openCount: open.length,
    openDetail: [say(short, "short"), say(over, "over")].filter(Boolean).join(", "),
  };
}

export default async function SettlementsPage() {
  const t = await loadTouringScope();
  if (!t.enabled) return <ModulesOff title="Show Settlements" clientName={t.ws.client?.name ?? null} />;

  const store = await db();
  const registry = t.ws.registry;
  const settlements =
    t.entityIds.length > 0 ? await store.list("show_settlements", { where: { entity_id: t.entityIds }, orderBy: "show_date" }) : [];
  const lineIds = [...new Set(settlements.map((s) => s.matched_statement_line_id).filter((id): id is string => Boolean(id)))];
  const docIds = [...new Set(settlements.map((s) => s.document_id).filter((id): id is string => Boolean(id)))];
  const [lines, docs, ledger, options] = await Promise.all([
    lineIds.length > 0 ? store.list("statement_lines", { where: { id: lineIds } }) : [],
    docIds.length > 0 ? store.list("documents", { where: { id: docIds } }) : [],
    settlements.length > 0 ? store.list("withholding_items", { where: { entity_id: t.entityIds } }) : [],
    loadDepositOptions(store, settlements),
  ]);
  const lineById = new Map(lines.map((l) => [l.id, l]));
  const docById = new Map(docs.map((d) => [d.id, d]));
  const accountBits = (accountId: string) => {
    const a = registry.accountById.get(accountId);
    return { account_name: a?.name ?? "Unknown account", account_mask: a?.account_mask ?? "" };
  };

  const view = (s: ShowSettlement): SettlementView => {
    const line = s.matched_statement_line_id ? lineById.get(s.matched_statement_line_id) : undefined;
    const doc = s.document_id ? docById.get(s.document_id) : undefined;
    return {
      id: s.id,
      entity_id: s.entity_id,
      show_date: s.show_date,
      venue: s.venue,
      city: s.city,
      region: s.region,
      promoter: s.promoter,
      currency: s.currency,
      gross_guarantee_cents: s.gross_guarantee_cents,
      overage_cents: s.overage_cents,
      deductions: s.deductions,
      total_deductions_cents: sumDeductions(s.deductions),
      net_per_settlement_cents: s.net_per_settlement_cents,
      matched_deposit_cents: s.matched_deposit_cents,
      variance_cents: s.variance_cents,
      status: s.status,
      notes: s.notes,
      expected_account_id: s.expected_account_id,
      document: doc ? { id: doc.id, file_name: doc.file_name } : null,
      // Only a line of the same entity is ever cited.
      deposit:
        line && line.entity_id === s.entity_id
          ? {
              ...accountBits(line.account_id),
              posted_date: line.posted_date,
              line_no: line.line_no,
              description: line.description,
              amount_cents: line.amount_cents,
            }
          : null,
      ledger: ledger
        .filter((w) => w.settlement_id === s.id)
        .map((w) => ({
          id: w.id,
          jurisdiction: w.jurisdiction,
          form: w.form,
          withheld_cents: w.withheld_cents,
          certificate_status: w.certificate_status,
        })),
      candidates: (options[s.id] ?? []).map((c) => ({
        line_id: c.line_id,
        ...accountBits(c.account_id),
        posted_date: c.posted_date,
        line_no: c.line_no,
        description: c.description,
        amount_cents: c.amount_cents,
        variance_cents: c.variance_cents,
        days_after_show: c.days_after_show,
        exact: c.exact,
      })),
      search_from: addDays(s.show_date, -3),
      search_to: addDays(s.show_date, 45),
    };
  };

  const withRows = t.entities.filter((e) => settlements.some((s) => s.entity_id === e.id));
  const without = t.entities.filter((e) => !withRows.includes(e));
  // Entities that already tour come first, so a new settlement defaults to one of them.
  const entityOptions: EntityOption[] = [...withRows, ...without].map((e) => ({
    id: e.id,
    label: t.entityTitle(e),
    accounts: t.accounts
      .filter((a) => a.entity_id === e.id)
      .map((a) => ({ id: a.id, label: `${a.name} ...${a.account_mask}` })),
  }));
  const llm = llmAvailable();

  return (
    <>
      <PageHeader
        title="Show Settlements"
        description="Each show from gross to bank deposit. A deposit that does not tie to its settlement stays a variance, to the cent, until you record what explains it."
        actions={<AddSettlementButton entities={entityOptions} llm={llm} />}
      />

      {withRows.length === 0 ? (
        <Section>
          <EmptyState
            icon={<Music2 />}
            title="No show settlements yet"
            description="Add a settlement to track it from gross guarantee to the bank deposit."
          />
        </Section>
      ) : (
        <div className="grid gap-8">
          {withRows.map((entity) => {
            const rows = settlements.filter((s) => s.entity_id === entity.id);
            const sum = summarize(rows);
            const option = entityOptions.find((o) => o.id === entity.id)!;
            return (
              <div key={entity.id} className="grid gap-3" data-entity={entity.short_name}>
                <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                  <StatCard
                    label="Shows"
                    value={sum.count}
                    hint={[
                      `${sum.matchedCount} with a deposit`,
                      sum.awaitingDeposit > 0 ? `${sum.awaitingDeposit} awaiting deposit` : null,
                      sum.awaitingSettlement > 0 ? `${sum.awaitingSettlement} awaiting settlement` : null,
                    ]
                      .filter(Boolean)
                      .join(", ")}
                  />
                  <StatCard label="Total net per settlements" value={<Totals totals={sum.net} />} hint="Gross plus overage, less itemized deductions" />
                  <StatCard
                    label="Total matched deposits"
                    value={<Totals totals={sum.deposits} />}
                    hint={`${sum.matchedCount} of ${plural(sum.count, "show")} matched to a statement line`}
                  />
                  <StatCard
                    label="Total open variance"
                    value={<Totals totals={sum.openVariance} />}
                    hint={
                      sum.openCount === 0
                        ? sum.resolved > 0
                          ? `None open. ${sum.resolved} explained with a note.`
                          : "Every matched deposit ties"
                        : `${sum.openDetail}${sum.resolved > 0 ? `. ${sum.resolved} explained with a note.` : ""}`
                    }
                    tone={sum.openCount === 0 ? "ok" : "bad"}
                  />
                </div>
                <Section
                  title={t.entityTitle(entity)}
                  description="In show date order. Open a row for the chain: gross, deductions, net per settlement, matched bank deposit, variance."
                  bodyClassName="overflow-x-auto"
                >
                  <SettlementTable rows={rows.map(view)} entity={option} llm={llm} />
                </Section>
              </div>
            );
          })}
        </div>
      )}

      {without.length > 0 && withRows.length > 0 ? (
        <p className="mt-4 text-xs text-muted-foreground">No settlements on file for {without.map((e) => t.entityTitle(e)).join(", ")}.</p>
      ) : null}
    </>
  );
}
