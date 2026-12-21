import { ChevronLeft, ChevronRight, Landmark } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { Mask, Money } from "@/components/app/money";
import { EmptyState, PageHeader, Section } from "@/components/app/page-header";
import { Callout, Pill } from "@/components/app/pill";
import { loadRegistry, loadWorkspace } from "@/lib/data";
import { db } from "@/lib/db";
import { DEFAULT_POSTING_RULES } from "@/lib/db/defaults";
import type { Account, Client, CoaAccount, Entity } from "@/lib/db/types";
import { formatDate, plural } from "@/lib/format";
import { cn } from "@/lib/utils";

import { AccountDialog } from "../account-dialog";
import { ArchiveClientButton, ClientDialog } from "../client-dialog";
import { EntitySheet } from "../entity-sheet";
import { BASIS_LABEL, CLIENT_KIND_LABEL, ENTITY_TYPE_LABEL, SUBSCRIPTION_LABEL } from "../options";
import { AccountsTable, ExcludedBadge, Fact, sortEntities } from "../registry-view";

export async function generateMetadata({ params }: { params: Promise<{ clientId: string }> }): Promise<Metadata> {
  const { clientId } = await params;
  const registry = await loadRegistry();
  return { title: registry.clientById.get(clientId)?.name ?? "Client" };
}

export default async function ClientPage({ params }: { params: Promise<{ clientId: string }> }) {
  const { clientId } = await params;
  const ws = await loadWorkspace();
  // Read from the full registry, not the scope, so an archived client can still be opened and restored.
  const client = ws.registry.clientById.get(clientId);
  if (!client) notFound();

  const entities = sortEntities(ws.registry.entities.filter((e) => e.client_id === client.id));
  const entityIds = entities.map((e) => e.id);
  const accounts = ws.registry.accounts.filter((a) => entityIds.includes(a.entity_id));
  const store = await db();
  const coa = entityIds.length > 0 ? await store.list("coa_accounts", { where: { entity_id: entityIds }, orderBy: "name" }) : [];

  return (
    <>
      <PageHeader
        eyebrow={
          <Link href="/clients" className="inline-flex items-center gap-1 hover:text-foreground">
            <ChevronLeft className="size-3.5" />
            Clients and Entities
          </Link>
        }
        title={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            {client.name}
            <span className="num text-sm font-medium text-muted-foreground">{client.code}</span>
            {client.is_archived ? <Pill tone="idle" solid>Archived</Pill> : null}
          </span>
        }
        description={`${plural(entities.length, "entity", "entities")} and ${plural(accounts.length, "account")}. Each account, rule and report belongs to exactly one entity.`}
        actions={
          <>
            <ClientDialog client={client} />
            <ArchiveClientButton client={client} />
            {client.is_archived ? null : (
              <EntitySheet clientId={client.id} clientName={client.name} defaultBatchSize={ws.settings.default_batch_size} />
            )}
          </>
        }
      />

      {client.is_archived ? (
        <Callout tone="warn" title="This client is archived" className="mb-6">
          It is hidden from closes, the calendar and the client switcher. Nothing was deleted. Restore it to work on it again.
        </Callout>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <ContactsCard client={client} />
        <Section title="Client settings">
          <dl className="grid grid-cols-2 gap-x-6 gap-y-3 px-4 py-4">
            <Fact label="Client kind">{CLIENT_KIND_LABEL[client.kind]}</Fact>
            <Fact label="Client since">
              <span className="num">{formatDate(client.created_at, { year: true })}</span>
            </Fact>
            <Fact label="Music and touring modules" className="col-span-2">
              {client.music_modules_enabled ? (
                <span className="flex flex-wrap items-center gap-2">
                  <Pill tone="ok" dot>
                    On
                  </Pill>
                  <span className="text-xs text-muted-foreground">Settlements, withholding, advances, intercompany, loans</span>
                </span>
              ) : (
                <Pill tone="idle">Off</Pill>
              )}
            </Fact>
            <Fact label="Internal notes" className="col-span-2">
              <span className={cn("whitespace-pre-wrap", !client.notes && "text-muted-foreground")}>
                {client.notes || "No notes yet."}
              </span>
            </Fact>
          </dl>
        </Section>
      </div>

      <div className="mt-6 space-y-6">
        {entities.length === 0 ? (
          <Section>
            <EmptyState
              icon={<Landmark />}
              title="No entities yet"
              description="Add the client's first entity, for example its operating LLC. Accounts, posting rules and the chart of accounts all hang off an entity."
              action={
                client.is_archived ? null : (
                  <EntitySheet clientId={client.id} clientName={client.name} defaultBatchSize={ws.settings.default_batch_size} />
                )
              }
            />
          </Section>
        ) : (
          entities.map((e) => (
            <EntityCard
              key={e.id}
              client={client}
              entity={e}
              accounts={accounts.filter((a) => a.entity_id === e.id)}
              coa={coa.filter((c) => c.entity_id === e.id)}
              defaultBatchSize={ws.settings.default_batch_size}
            />
          ))
        )}
      </div>
    </>
  );
}

function ContactsCard({ client }: { client: Client }) {
  const rows = [
    { role: "Primary contact", name: client.primary_contact_name, email: client.primary_contact_email },
    { role: "Manager", name: client.manager_name, email: client.manager_email },
    { role: "Bookkeeper", name: client.bookkeeper_name, email: client.bookkeeper_email },
  ];
  return (
    <Section title="Default contacts" description="Default recipients for open items and monthly packages.">
      <ul className="grid divide-y divide-border sm:grid-cols-3 sm:divide-x sm:divide-y-0">
        {rows.map((r) => (
          <li key={r.role} className="min-w-0 px-4 py-4">
            <div className="text-[11px] font-medium text-muted-foreground">{r.role}</div>
            {r.name || r.email ? (
              <>
                <div className="mt-0.5 text-[13px] font-medium">{r.name ?? "No name on file"}</div>
                {r.email ? (
                  <a href={`mailto:${r.email}`} className="text-[13px] break-all text-muted-foreground hover:text-foreground">
                    {r.email}
                  </a>
                ) : (
                  <div className="text-[13px] text-muted-foreground">No email on file</div>
                )}
              </>
            ) : (
              <div className="mt-0.5 text-[13px] text-muted-foreground">Not set</div>
            )}
          </li>
        ))}
      </ul>
    </Section>
  );
}

const SUBHEAD = "text-[11px] font-semibold tracking-wide text-muted-foreground uppercase";

function EntityCard({
  client,
  entity: e,
  accounts,
  coa,
  defaultBatchSize,
}: {
  client: Client;
  entity: Entity;
  accounts: Account[];
  coa: CoaAccount[];
  defaultBatchSize: number;
}) {
  const rules = { ...DEFAULT_POSTING_RULES, ...e.posting_rules };
  const inClose = accounts.filter((a) => !e.is_excluded && !a.is_excluded && a.is_active).length;

  return (
    <Section
      className={cn("scroll-mt-20", e.is_excluded && "border-dashed")}
      bodyClassName={cn(e.is_excluded && "bg-muted/50")}
      title={
        <span id={`entity-${e.id}`} className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className={cn("text-base font-semibold", e.is_excluded && "text-muted-foreground")}>{e.name}</span>
          <Pill tone="idle">{ENTITY_TYPE_LABEL[e.entity_type]}</Pill>
          {e.is_excluded ? <ExcludedBadge /> : null}
        </span>
      }
      description={
        e.is_excluded
          ? "Shown for reference. Never swept into closes, totals or the Combined View."
          : `${e.short_name}: ${plural(accounts.length, "account")}, ${inClose} in closes`
      }
      actions={
        <>
          <EntitySheet
            clientId={client.id}
            clientName={client.name}
            entity={e}
            accountCount={accounts.length}
            defaultBatchSize={defaultBatchSize}
          />
          <AccountDialog entityId={e.id} entityName={e.name} entityExcluded={e.is_excluded} />
        </>
      }
    >
      {e.is_excluded ? (
        <div className="border-b border-border px-4 py-3 text-[13px]">
          <span className="font-medium">Why it is excluded: </span>
          <span className="text-muted-foreground">{e.exclusion_reason ?? "No reason on file."}</span>
        </div>
      ) : null}

      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 px-4 py-4 sm:grid-cols-3 xl:grid-cols-6">
        <Fact label="QBO company">{e.qbo_company_name ?? <span className="text-muted-foreground">None</span>}</Fact>
        <Fact label="Subscription">{SUBSCRIPTION_LABEL[e.qbo_subscription]}</Fact>
        <Fact label="Accounting basis">{BASIS_LABEL[e.accounting_basis]}</Fact>
        <Fact label="EIN">{e.ein_last4 ? <Mask last4={e.ein_last4} /> : <span className="text-muted-foreground">Not on file</span>}</Fact>
        <Fact label="Reconciliation due">
          <span className="num">{e.recon_due_days}</span> days after statement close
        </Fact>
        <Fact label="Monthly package due">
          Day <span className="num">{e.package_due_day}</span> of the next month
        </Fact>
      </dl>

      <div className="border-t border-border px-4 py-4">
        <h3 className={SUBHEAD}>Posting rules</h3>
        <dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
          <Fact label="Vendor/Payee on feed lines">{rules.blank_vendor_on_feed ? "Kept blank" : "Filled in"}</Fact>
          <Fact label="Memo">
            {rules.structured_memo ? (
              <span className="num text-xs whitespace-normal">EVENT | BUCKET | PAYEE | DETAIL || bank text</span>
            ) : (
              "Free-form"
            )}
          </Fact>
          <Fact label="Personal card charges">{rules.personal_card_by_merchant ? "By merchant" : "Owner Draws by default"}</Fact>
          <Fact label="Stop threshold, unknown payees">
            <Money cents={rules.stop_threshold_cents} symbol /> <span className="text-muted-foreground">and above stops for you</span>
          </Fact>
          <Fact label="Auto lane">
            {rules.auto_lane_under_cents === null ? (
              "Off"
            ) : (
              <>
                Under <Money cents={rules.auto_lane_under_cents} symbol />{" "}
                <span className="text-muted-foreground">same day, same amount</span>
              </>
            )}
          </Fact>
          <Fact label="Claude for Chrome batch size">
            <span className="num">{rules.batch_size}</span> lines
          </Fact>
          {rules.notes ? (
            <Fact label="Posting notes" className="sm:col-span-2 lg:col-span-3">
              <span className="whitespace-pre-wrap">{rules.notes}</span>
            </Fact>
          ) : null}
        </dl>
      </div>

      <div className="border-t border-border">
        <h3 className={cn(SUBHEAD, "px-4 pt-4 pb-1")}>Accounts</h3>
        <AccountsTable
          accounts={accounts}
          entityExcluded={e.is_excluded}
          rowAction={(a) => <AccountDialog entityId={e.id} entityName={e.name} entityExcluded={e.is_excluded} account={a} />}
        />
      </div>

      <ChartOfAccounts coa={coa} />
    </Section>
  );
}

const TH = "px-3 py-2 text-left text-[11px] font-semibold tracking-wide text-muted-foreground uppercase whitespace-nowrap";

/** Read-only. The chart is loaded from QBO's own Account List, never typed in here. */
function ChartOfAccounts({ coa }: { coa: CoaAccount[] }) {
  const inactive = coa.filter((c) => !c.is_active).length;
  const source = (
    <>
      Loaded by uploading this entity&apos;s QBO Account List in the{" "}
      <Link href="/vault" className="font-medium text-foreground underline underline-offset-3">
        Document Vault
      </Link>
      . It is read-only here.
    </>
  );

  if (coa.length === 0) {
    return (
      <div className="border-t border-border px-4 py-4">
        <h3 className={SUBHEAD}>Chart of accounts</h3>
        <p className="mt-2 text-[13px] text-muted-foreground">No chart of accounts loaded yet. {source}</p>
      </div>
    );
  }

  return (
    <details className="group border-t border-border">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 select-none hover:bg-accent/60 [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
        <span className={SUBHEAD}>Chart of accounts</span>
        <Pill tone="idle" className="num">
          {plural(coa.length, "account")}
        </Pill>
        {inactive > 0 ? <span className="text-xs text-muted-foreground">{inactive} inactive</span> : null}
      </summary>
      <p className="px-4 pb-3 text-xs text-muted-foreground">{source}</p>
      <div className="scroll-thin max-h-96 overflow-auto border-t border-border">
        <table className="w-full min-w-[640px] border-collapse text-[13px]">
          <thead className="sticky top-0 bg-card">
            <tr className="border-b border-border">
              <th className={cn(TH, "pl-4")}>Number</th>
              <th className={TH}>Account</th>
              <th className={TH}>Type</th>
              <th className={TH}>Detail type</th>
              <th className={cn(TH, "pr-4")}>Statement</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {coa.map((c) => (
              <tr key={c.id} className={cn(!c.is_active && "text-muted-foreground")}>
                <td className="num px-3 py-1.5 pl-4 text-muted-foreground">{c.number ?? ""}</td>
                <td className="px-3 py-1.5 font-medium">
                  {c.name}
                  {!c.is_active ? <span className="ml-2 text-[11px] font-normal">inactive</span> : null}
                </td>
                <td className="px-3 py-1.5 whitespace-nowrap">{c.account_type}</td>
                <td className="px-3 py-1.5 whitespace-nowrap text-muted-foreground">{c.detail_type ?? ""}</td>
                <td className="px-3 py-1.5 pr-4 whitespace-nowrap text-muted-foreground">
                  {c.is_balance_sheet ? "Balance sheet" : "Profit and loss"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}
