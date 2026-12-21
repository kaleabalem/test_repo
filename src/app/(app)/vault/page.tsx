import { ArrowLeft, Check, CheckCircle2, FolderLock } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";

import { Mask } from "@/components/app/money";
import { EmptyState, PageHeader, Section, StatCard } from "@/components/app/page-header";
import { Pill } from "@/components/app/pill";
import { Button } from "@/components/ui/button";
import { requireUser } from "@/lib/auth";
import { loadWorkspace } from "@/lib/data";
import { db } from "@/lib/db";
import { DOC_TYPES, type AccountPeriod, type DocType, type DocumentRow, type Job } from "@/lib/db/types";
import { periodLabel, plural, todayISO } from "@/lib/format";
import { DOC_TYPE_LABEL, DOC_TYPE_ORDER } from "@/lib/ingest/doc-types";
import { runMode } from "@/lib/env";
import { llmAvailable } from "@/lib/llm/client";

import { DocumentTable } from "./document-table";
import { attention, buildChecklist, buildDocViews, isPeriod, matchesType, TYPE_GROUP_LABEL, TYPE_GROUPS, type ChecklistItem, type TypeFilter } from "./model";
import { UploadZone } from "./upload-zone";
import { VaultFilters } from "./vault-filters";

export const metadata: Metadata = { title: "Document Vault" };

type Query = Record<string, string | string[] | undefined>;
const one = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value);

/** On file reads as a green check and the file's kind. Every other state spells itself out. */
function ChecklistPill({ item }: { item: ChecklistItem }) {
  const onFile = item.state === "on_file";
  return (
    <Pill tone={item.tone} dot={!onFile} title={item.detail ? `${item.label}: ${item.detail}` : item.label}>
      {onFile ? <Check className="size-3" aria-hidden /> : null}
      {onFile ? item.label.replace(/ on file$/, "") : item.label}
      {onFile ? <span className="sr-only"> on file</span> : null}
    </Pill>
  );
}

export default async function VaultPage({ searchParams }: { searchParams: Promise<Query> }) {
  const query = await searchParams;
  const user = await requireUser();
  const ws = await loadWorkspace();
  const store = await db();

  // Links from the close tracker and the calendar name the month: /vault?period=2026-11
  const asked = one(query.period);
  const period = isPeriod(asked) ? asked : ws.scope.period;
  const otherMonth = period !== ws.scope.period;
  const today = todayISO(ws.settings.timezone);

  const rawType = one(query.type) ?? "all";
  const typeFilter: TypeFilter = (TYPE_GROUPS as readonly string[]).includes(rawType) || (DOC_TYPES as readonly string[]).includes(rawType) ? (rawType as TypeFilter) : "all";
  const rawEntity = one(query.entity) ?? "all";
  const entityFilter = ws.entities.some((e) => e.id === rawEntity) ? rawEntity : "all";
  const allPeriods = one(query.all) === "1";

  // Every entity in scope, excluded ones included: their files are shown and flagged, never read into a close.
  const entityIds = ws.entities.map((e) => e.id);
  let allDocuments: DocumentRow[] = [];
  let accountPeriods: AccountPeriod[] = [];
  let jobs: Job[] = [];
  if (entityIds.length > 0) {
    [allDocuments, accountPeriods, jobs] = await Promise.all([
      store.list("documents", { where: { entity_id: entityIds }, orderBy: "uploaded_at", ascending: false }),
      store.list("account_periods", { where: { entity_id: entityIds } }),
      store.list("jobs", { where: { kind: "parse_document", entity_id: entityIds } }),
    ]);
  }

  const ofMonth = allDocuments.filter((d) => d.period === period);
  // Files not tied to a month (the account list, undated supporting documents) show in every month.
  const inView = allDocuments.filter((d) => allPeriods || d.period === period || d.period === null);
  const shown = inView.filter((d) => matchesType(d.doc_type, typeFilter) && (entityFilter === "all" || d.entity_id === entityFilter));
  const llmReady = llmAvailable();

  const rows = buildDocViews({
    documents: shown,
    allDocuments,
    entityById: ws.registry.entityById,
    accountById: ws.registry.accountById,
    accountPeriods,
    jobs,
    llmReady,
    timezone: ws.settings.timezone,
  });

  const checklist = buildChecklist({
    accounts: ws.includedAccounts,
    entityById: ws.registry.entityById,
    accountPeriods,
    documents: ofMonth,
    period,
    today,
  });
  const checklistByEntity = ws.includedEntities
    .map((e) => ({ entity: e, rows: checklist.rows.filter((r) => r.entityId === e.id) }))
    .filter((g) => g.rows.length > 0);
  const excludedCount = ws.entities.filter((e) => e.is_excluded).length + ws.accounts.filter((a) => a.is_excluded && !ws.registry.entityById.get(a.entity_id)?.is_excluded).length;

  // Counted over the whole month, whatever the table filters show.
  const { needReview, unread } = attention(
    buildDocViews({
      documents: ofMonth,
      allDocuments,
      entityById: ws.registry.entityById,
      accountById: ws.registry.accountById,
      accountPeriods,
      jobs,
      llmReady,
      timezone: ws.settings.timezone,
    }),
  );
  const monthLong = periodLabel(period, { long: true });
  const monthShort = periodLabel(period);

  const typesInView = new Set<DocType>(inView.map((d) => d.doc_type));
  const filterKey = `${typeFilter}:${entityFilter}:${allPeriods ? "all" : period}`;

  return (
    <>
      <PageHeader
        eyebrow={monthLong}
        title="Document Vault"
        description="Statements, QBO exports and supporting documents, stored privately and filed to one entity each. Every figure the app shows traces back to a file here."
        actions={
          otherMonth ? (
            <Button asChild variant="outline" className="bg-card">
              <Link href="/vault">
                <ArrowLeft /> Back to {periodLabel(ws.scope.period)}
              </Link>
            </Button>
          ) : null
        }
      />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label={`Files for ${monthShort}`} value={ofMonth.length} hint={`${plural(allDocuments.length, "file")} in the vault for ${ws.client ? ws.client.name : "all clients"}`} tone="idle" />
        <StatCard
          label="Still missing"
          value={checklist.missing}
          hint={checklist.missing === 0 ? "Nothing that is due is missing" : "Statements or QBO exports that are due"}
          tone={checklist.missing > 0 ? "bad" : "ok"}
        />
        <StatCard label="Need review" value={needReview} hint="Read, with something to check against the source" tone={needReview > 0 ? "warn" : "ok"} />
        <StatCard
          label="Not read yet"
          value={unread}
          hint={unread === 0 ? "No file for the month is waiting to be read" :llmReady ? "PDFs waiting for Claude or a retry" : "PDFs waiting: the Claude API key is not set"}
          tone={unread > 0 ? "warn" : "ok"}
        />
      </div>

      <div className="mt-6 grid grid-cols-1 items-start gap-6 xl:grid-cols-[minmax(0,1fr)_400px]">
        <Section title="Upload" description="Drop several files at once. Each file's type, entity, account and month is prefilled where the file makes it clear, and you confirm before anything is stored.">
          {ws.entities.length === 0 ? (
            <EmptyState icon={<FolderLock />} title="No entities yet" description="A file always belongs to one entity. Add a client and its entities first." action={<Button asChild variant="outline" className="bg-card"><Link href="/clients">Open clients</Link></Button>} />
          ) : (
            <UploadZone
              key={`${ws.client?.id ?? "all"}:${period}`}
              clients={ws.clients.map((c) => ({ id: c.id, name: c.name }))}
              entities={ws.entities.map((e) => ({ id: e.id, clientId: e.client_id, name: e.name, shortName: e.short_name, excluded: e.is_excluded }))}
              accounts={ws.accounts.map((a) => ({
                id: a.id,
                entityId: a.entity_id,
                name: a.name,
                mask: a.account_mask.slice(-4),
                type: a.account_type,
                closeDay: a.statement_close_day,
                excluded: a.is_excluded,
                active: a.is_active,
              }))}
              defaultClientId={ws.client?.id ?? null}
              defaultPeriod={period}
              llmReady={llmReady}
              directUpload={runMode() === "supabase"}
              userId={user.id}
            />
          )}
        </Section>

        <Section
          title={`What is still missing for ${monthLong}`}
          description="One statement and one QBO register export per account."
          actions={
            checklist.rows.length === 0 ? null : checklist.missing > 0 ? (
              <Pill tone="bad" dot>
                {checklist.missing} missing
              </Pill>
            ) : checklist.attention > 0 ? (
              <Pill tone="warn" dot>
                {checklist.attention} to finish
              </Pill>
            ) : (
              <Pill tone="ok" dot>
                Complete
              </Pill>
            )
          }
        >
          {checklist.rows.length === 0 ? (
            <EmptyState icon={<CheckCircle2 />} title="No accounts in scope" description="Accounts that take part in the close show here with what each one still needs." />
          ) : (
            <>
              <ul className="divide-y divide-border">
                {checklistByEntity.map(({ entity, rows: accountRows }) => (
                  <li key={entity.id} className="px-4 py-3">
                    <div className="text-xs font-semibold">{entity.short_name}</div>
                    <ul className="mt-2 space-y-2">
                      {accountRows.map((r) => {
                        // File names of unread or flagged uploads are worth showing. "Missing" already says it all.
                        const details = [r.statement, r.register].filter((i) => (i.state === "review" || i.state === "waiting") && i.detail);
                        return (
                          <li key={r.accountId} data-account-id={r.accountId}>
                            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                              <span className="min-w-0 truncate text-[13px]">
                                {r.accountName} <Mask last4={r.accountMask} className="text-xs" />
                              </span>
                              <span className="flex flex-wrap items-center gap-1.5">
                                <ChecklistPill item={r.statement} />
                                <ChecklistPill item={r.register} />
                              </span>
                            </div>
                            {details.map((d, i) => (
                              <p key={i} className="mt-0.5 truncate text-[11px] text-muted-foreground" title={d.detail ?? undefined}>
                                {d.label}: {d.detail}
                              </p>
                            ))}
                          </li>
                        );
                      })}
                    </ul>
                  </li>
                ))}
              </ul>
              {excludedCount > 0 ? (
                <p className="border-t border-border px-4 py-2.5 text-[11px] text-muted-foreground">
                  Excluded entities and accounts are not part of the close, so they are not listed. Files uploaded for them are stored and never read.
                </p>
              ) : null}
            </>
          )}
        </Section>
      </div>

      <Section
        className="mt-6"
        title="Documents"
        description={
          allPeriods
            ? `Showing ${shown.length} of ${plural(allDocuments.length, "file")}, every month.`
            : `Showing ${shown.length} of ${plural(inView.length, "file")} for ${monthLong}, with files that are not tied to a month.`
        }
        actions={
          <VaultFilters
            key={filterKey}
            type={typeFilter}
            entity={entityFilter}
            allPeriods={allPeriods}
            period={otherMonth ? period : null}
            periodText={monthShort}
            typeGroups={TYPE_GROUPS.map((g) => ({ value: g, label: TYPE_GROUP_LABEL[g] }))}
            types={DOC_TYPE_ORDER.filter((t) => typesInView.has(t) || t === typeFilter).map((t) => ({ value: t, label: DOC_TYPE_LABEL[t] }))}
            entities={ws.entities.map((e) => ({ value: e.id, label: e.is_excluded ? `${e.short_name} (excluded)` : e.short_name }))}
          />
        }
      >
        {rows.length === 0 ? (
          <EmptyState
            icon={<FolderLock />}
            title={inView.length === 0 ? `Nothing uploaded for ${monthLong} yet` : "No documents match these filters"}
            description={
              inView.length === 0
                ? "Upload the month's statements and QBO exports above. Turn on All months to see earlier files."
                : "Change the type or entity filter, or turn on All months."
            }
          />
        ) : (
          <DocumentTable rows={rows} />
        )}
      </Section>
    </>
  );
}
