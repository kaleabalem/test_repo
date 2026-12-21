import { ListChecks } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";

import { EmptyState, PageHeader, StatCard } from "@/components/app/page-header";
import { Pill } from "@/components/app/pill";
import { Button } from "@/components/ui/button";
import { loadWorkspace } from "@/lib/data";
import { db } from "@/lib/db";
import { maskAccount, plural } from "@/lib/format";
import { loadEntityRules } from "@/lib/services/rules";

import type { RuleEntityView } from "./rule-logic";
import { RuleRadar } from "./rule-radar";
import { RulesTable } from "./rules-table";

export const metadata: Metadata = { title: "Standing Rules" };

const uniq = (values: string[]) => [...new Set(values.map((v) => v.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));

export default async function RulesPage({ searchParams }: { searchParams: Promise<{ entity?: string | string[] }> }) {
  const sp = await searchParams;
  const wanted = Array.isArray(sp.entity) ? sp.entity[0] : sp.entity;
  const ws = await loadWorkspace();
  const store = await db();

  const inScope = ws.entities;
  const chosen = wanted && inScope.some((e) => e.id === wanted) ? inScope.filter((e) => e.id === wanted) : inScope;

  // One block per entity. Rules, proposals and categories of different entities are never combined.
  const blocks = (
    await Promise.all(
      chosen.map(async (entity) => {
        const [{ rules, radar }, coa] = await Promise.all([
          loadEntityRules(store, entity),
          store.list("coa_accounts", { where: { entity_id: entity.id, is_active: true }, orderBy: "name" }),
        ]);
        const view: RuleEntityView = {
          id: entity.id,
          short_name: entity.short_name,
          name: entity.name,
          client_code: ws.registry.clientById.get(entity.client_id)?.code ?? "",
          is_excluded: entity.is_excluded,
          auto_lane_under_cents: entity.posting_rules.auto_lane_under_cents,
          coa: coa.map((a) => ({ name: a.name, account_type: a.account_type })),
          accounts: ws.accounts
            .filter((a) => a.entity_id === entity.id && a.is_active)
            .map((a) => ({ id: a.id, label: `${a.name} ${maskAccount(a.account_mask)}` })),
          events: uniq(["GENERAL", ...rules.map((r) => r.event)]),
          buckets: uniq(rules.map((r) => r.bucket)),
        };
        return { entity, view, rules, radar };
      }),
    )
  )
    // Excluded entities are shown only when they already carry rules, flagged, and never get proposals.
    .filter((b) => !b.entity.is_excluded || b.rules.length > 0);

  const active = blocks.reduce((n, b) => n + b.rules.filter((r) => r.is_active).length, 0);
  const lane = blocks.reduce((n, b) => n + b.rules.filter((r) => r.is_active && r.pre_approved).length, 0);
  const proposals = blocks.reduce((n, b) => n + b.radar.length, 0);
  const filtered = chosen.length !== inScope.length;

  return (
    <>
      <PageHeader
        title="Standing Rules"
        description="Rules classify recurring bank and card lines the same way every month. Each rule belongs to one entity and never applies to another. A rule only suggests a category and memo: every line still waits for your approval in the Hold Queue."
        actions={
          <>
            {filtered ? (
              <Button asChild variant="outline" size="sm">
                <Link href="/rules">Show all entities</Link>
              </Button>
            ) : null}
            <Button asChild variant="outline" size="sm">
              <Link href="/holds">Open the Hold Queue</Link>
            </Button>
          </>
        }
      />

      {blocks.length === 0 ? (
        <section className="card-surface">
          <EmptyState
            icon={<ListChecks />}
            title="No entities in scope"
            description="Choose a client in the top bar, or add a client and its entities, to set up standing rules."
          />
        </section>
      ) : (
        <>
          <div className="mb-6 grid gap-3 sm:grid-cols-3">
            <StatCard label="Active rules" value={active} hint={`Across ${plural(blocks.length, "entity", "entities")}, each with its own rules`} />
            <StatCard label="Pre-approved lane rules" value={lane} hint="Matching small lines are grouped for one Approve all click" />
            <StatCard
              label="Rule Radar suggestions"
              value={proposals}
              tone={proposals > 0 ? "ai" : undefined}
              hint="Proposals only. Nothing exists until you create it"
            />
          </div>

          {blocks.length > 1 ? (
            <nav aria-label="Entities" className="mb-5 flex flex-wrap gap-1.5">
              {blocks.map((b) => (
                <a
                  key={b.entity.id}
                  href={`#entity-${b.entity.id}`}
                  className="inline-flex h-7 items-center gap-1.5 rounded-full border border-border bg-card px-2.5 text-xs font-medium hover:border-input"
                >
                  {b.entity.short_name}
                  <span className="num text-muted-foreground">{b.rules.filter((r) => r.is_active).length}</span>
                  {b.radar.length > 0 ? <span className="size-1.5 rounded-full bg-ai" title="Rule Radar has suggestions" /> : null}
                </a>
              ))}
            </nav>
          ) : null}

          <div className="space-y-8">
            {blocks.map(({ entity, view, rules, radar }) => (
              <section key={entity.id} id={`entity-${entity.id}`} className="scroll-mt-20 space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-base font-semibold">{entity.name}</h2>
                  {view.client_code ? <Pill tone="idle">{view.client_code}</Pill> : null}
                  {entity.is_excluded ? (
                    <Pill tone="warn" title={entity.exclusion_reason ?? undefined}>
                      Excluded: shown, never swept into closes
                    </Pill>
                  ) : null}
                </div>
                <RuleRadar entity={view} cards={radar} />
                <div className="card-surface overflow-hidden">
                  <RulesTable entity={view} rules={rules} />
                </div>
              </section>
            ))}
          </div>
        </>
      )}
    </>
  );
}
