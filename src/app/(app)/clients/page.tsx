import { ArrowRight, Building2, Music2 } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";

import { Mask } from "@/components/app/money";
import { EmptyState, PageHeader, Section, StatCard } from "@/components/app/page-header";
import { Pill } from "@/components/app/pill";
import { Button } from "@/components/ui/button";
import { loadWorkspace } from "@/lib/data";
import type { Account, Client, Entity } from "@/lib/db/types";
import { plural } from "@/lib/format";
import { cn } from "@/lib/utils";

import { ArchiveClientButton, ClientDialog } from "./client-dialog";
import { BASIS_LABEL, CLIENT_KIND_LABEL, ENTITY_TYPE_LABEL, SUBSCRIPTION_LABEL } from "./options";
import { AccountsTable, ExcludedBadge, Fact, sortEntities } from "./registry-view";

export const metadata: Metadata = { title: "Clients and Entities" };

function contactsLine(c: Client): string {
  const parts = [
    c.primary_contact_name ? `Primary: ${c.primary_contact_name}` : null,
    c.manager_name ? `Manager: ${c.manager_name}` : null,
    c.bookkeeper_name ? `Bookkeeper: ${c.bookkeeper_name}` : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : "No contacts on file yet";
}

export default async function ClientsPage() {
  const ws = await loadWorkspace();
  const entitiesOf = (clientId: string) => sortEntities(ws.entities.filter((e) => e.client_id === clientId));
  const accountsOf = (entityId: string) => ws.accounts.filter((a) => a.entity_id === entityId);

  const excludedEntities = ws.entities.filter((e) => e.is_excluded);
  const includedIds = new Set(ws.includedEntities.map((e) => e.id));
  // Excluded on its own, or sitting under an excluded entity: either way it is never swept in.
  const excludedAccounts = ws.accounts.filter((a) => a.is_excluded || !includedIds.has(a.entity_id));
  const inactiveAccounts = ws.accounts.filter((a) => !a.is_active && !a.is_excluded && includedIds.has(a.entity_id));
  const feedProblems = ws.includedAccounts.filter((a) => a.feed_status === "error" || a.feed_status === "disconnected");
  const archived = ws.registry.clients.filter((c) => c.is_archived);

  return (
    <>
      <PageHeader
        title="Clients and Entities"
        description="Each client, its entities and their financial accounts. Every account belongs to exactly one entity. Anything marked Excluded / Non-LLC stays visible here and is never swept into a close."
        actions={<ClientDialog />}
      />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard
          label="Clients"
          value={ws.clients.length}
          hint={ws.client ? `Showing ${ws.client.name} only` : archived.length > 0 ? `${archived.length} archived` : "All active clients"}
        />
        <StatCard
          label="Entities in closes"
          value={ws.includedEntities.length}
          hint={excludedEntities.length > 0 ? `${excludedEntities.length} excluded, shown below` : "None excluded"}
        />
        <StatCard
          label="Accounts in closes"
          value={ws.includedAccounts.length}
          hint={
            excludedAccounts.length + inactiveAccounts.length > 0
              ? [
                  excludedAccounts.length > 0 ? `${excludedAccounts.length} excluded` : null,
                  inactiveAccounts.length > 0 ? `${inactiveAccounts.length} inactive` : null,
                ]
                  .filter(Boolean)
                  .join(", ")
              : "None excluded"
          }
        />
        <StatCard
          label="Bank feed errors"
          value={feedProblems.length}
          tone={feedProblems.length > 0 ? "bad" : "ok"}
          hint={
            feedProblems.length > 0
              ? feedProblems.map((a) => `${ws.registry.entityById.get(a.entity_id)?.short_name ?? ""} ...${a.account_mask}`).join(", ")
              : "Every connected feed is syncing"
          }
        />
      </div>

      {ws.client ? (
        <p className="mt-4 text-xs text-muted-foreground">
          The top bar is set to {ws.client.name}. Choose All clients there to see the whole registry.
        </p>
      ) : null}

      <div className="mt-6 space-y-6">
        {ws.clients.length === 0 ? (
          <Section>
            <EmptyState
              icon={<Building2 />}
              title="No clients yet"
              description="Add a client, then its entities and their bank, card and wallet accounts. Closes start from this registry."
              action={<ClientDialog />}
            />
          </Section>
        ) : (
          ws.clients.map((c) => <ClientCard key={c.id} client={c} entities={entitiesOf(c.id)} accountsOf={accountsOf} />)
        )}

        {archived.length > 0 ? (
          <Section
            title="Archived clients"
            description="Hidden from closes, the calendar and the client switcher. Nothing was deleted, and each one can be restored."
          >
            <ul className="divide-y divide-border">
              {archived.map((c) => (
                <li key={c.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                  <div className="min-w-0">
                    <Link href={`/clients/${c.id}`} className="text-sm font-medium text-muted-foreground hover:text-foreground">
                      {c.name}
                    </Link>
                    <span className="num ml-2 text-[11px] text-muted-foreground">{c.code}</span>
                  </div>
                  <ArchiveClientButton client={c} size="sm" />
                </li>
              ))}
            </ul>
          </Section>
        ) : null}
      </div>
    </>
  );
}

function ClientCard({
  client,
  entities,
  accountsOf,
}: {
  client: Client;
  entities: Entity[];
  accountsOf: (entityId: string) => Account[];
}) {
  return (
    <Section
      title={
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Link href={`/clients/${client.id}`} className="text-base font-semibold hover:underline hover:underline-offset-4">
            {client.name}
          </Link>
          <span className="num text-[11px] font-medium text-muted-foreground">{client.code}</span>
          <Pill tone="idle">{CLIENT_KIND_LABEL[client.kind]}</Pill>
          {client.music_modules_enabled ? (
            <Pill tone="idle">
              <Music2 className="size-3" />
              Music and touring
            </Pill>
          ) : null}
        </span>
      }
      description={contactsLine(client)}
      actions={
        <Button asChild variant="outline" size="sm" className="bg-card">
          <Link href={`/clients/${client.id}`}>
            Manage <ArrowRight />
          </Link>
        </Button>
      }
    >
      {entities.length === 0 ? (
        <EmptyState
          title="No entities yet"
          description="Open the client to add its first entity and accounts."
          className="py-8"
        />
      ) : (
        <div className="divide-y divide-border">
          {entities.map((e) => (
            <EntityBlock key={e.id} entity={e} accounts={accountsOf(e.id)} />
          ))}
        </div>
      )}
    </Section>
  );
}

function EntityBlock({ entity: e, accounts }: { entity: Entity; accounts: Account[] }) {
  const inClose = accounts.filter((a) => !e.is_excluded && !a.is_excluded && a.is_active).length;
  return (
    <div className={cn(e.is_excluded && "bg-muted/50")}>
      <div className="flex flex-wrap items-start justify-between gap-x-8 gap-y-3 px-4 pt-4 pb-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 className={cn("text-sm font-semibold", e.is_excluded && "text-muted-foreground")}>{e.name}</h3>
            <Pill tone="idle">{ENTITY_TYPE_LABEL[e.entity_type]}</Pill>
            {e.is_excluded ? <ExcludedBadge /> : null}
          </div>
          {e.is_excluded ? (
            <p className="mt-1.5 max-w-xl text-xs text-muted-foreground">
              {e.exclusion_reason ? `${e.exclusion_reason} ` : ""}Never swept into closes.
            </p>
          ) : (
            <p className="mt-1 text-xs text-muted-foreground">
              {plural(accounts.length, "account")}
              {inClose !== accounts.length ? `, ${inClose} in closes` : ""}
            </p>
          )}
        </div>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-2 sm:flex sm:flex-wrap sm:gap-x-7">
          <Fact label="QBO company">{e.qbo_company_name ?? <span className="text-muted-foreground">None</span>}</Fact>
          <Fact label="Subscription">{SUBSCRIPTION_LABEL[e.qbo_subscription]}</Fact>
          <Fact label="Basis">{BASIS_LABEL[e.accounting_basis]}</Fact>
          <Fact label="EIN">{e.ein_last4 ? <Mask last4={e.ein_last4} /> : <span className="text-muted-foreground">Not on file</span>}</Fact>
        </dl>
      </div>
      <AccountsTable accounts={accounts} entityExcluded={e.is_excluded} className="border-t border-border/70" />
    </div>
  );
}
