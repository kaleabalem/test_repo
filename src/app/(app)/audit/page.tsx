import { Lock } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";

import { PageHeader, Section } from "@/components/app/page-header";
import { Callout } from "@/components/app/pill";
import { loadWorkspace } from "@/lib/data";
import { db } from "@/lib/db";
import type { AuditLog } from "@/lib/db/types";
import { formatTimestamp, todayISO } from "@/lib/format";

import { AuditTable, type AuditRow } from "./audit-table";

export const metadata: Metadata = { title: "Audit Log" };

/** Entries are loaded newest first, this many at a time. Older ones are one click away. */
const STEP = 2000;
const MAX = 50_000;

export default async function AuditPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const sp = await searchParams;
  const asked = Number(Array.isArray(sp.n) ? sp.n[0] : sp.n);
  const limit = Number.isFinite(asked) && asked > 0 ? Math.min(MAX, Math.ceil(asked / STEP) * STEP) : STEP;

  const ws = await loadWorkspace();
  const store = await db();
  const tz = ws.settings.timezone;
  // The log is a permanent record: archived clients keep their history in the all-clients view.
  const clientIds = (ws.client ? [ws.client] : ws.registry.clients).map((c) => c.id);
  const inScope = new Set(clientIds);

  // Two reads, because the store filters by equality only: entries of the clients in
  // scope, and entries with no client (settings and other practice-wide changes).
  const [ofClients, noClient] = await Promise.all([
    store.list("audit_logs", { where: { client_id: clientIds }, orderBy: "created_at", ascending: false, limit }),
    store.list("audit_logs", { where: { client_id: null }, orderBy: "created_at", ascending: false, limit }),
  ]);
  // An entry with no client but with an entity still belongs to that entity's client.
  const practiceWide = noClient.filter((log) => {
    if (!log.entity_id) return true;
    const entity = ws.registry.entityById.get(log.entity_id);
    return entity ? inScope.has(entity.client_id) : false;
  });
  const truncated = ofClients.length >= limit || noClient.length >= limit;
  const stamp = (log: AuditLog) => Date.parse(log.created_at) || 0;
  const logs = [...ofClients, ...practiceWide].sort((a, b) => stamp(b) - stamp(a)).slice(0, limit);

  const rows: AuditRow[] = logs.map((log) => {
    const entity = log.entity_id ? ws.registry.entityById.get(log.entity_id) : undefined;
    const client = ws.registry.clientById.get(log.client_id ?? entity?.client_id ?? "");
    return {
      id: log.id,
      ts: stamp(log),
      time: formatTimestamp(log.created_at, tz),
      iso: log.created_at,
      actor: log.actor,
      action: log.action,
      family: log.action.includes(".") ? log.action.slice(0, log.action.indexOf(".")) : log.action,
      summary: log.summary,
      client: client?.name ?? "",
      entity: entity?.short_name ?? "",
      subjectType: log.subject_type,
      subjectId: log.subject_id,
      detail: log.detail && Object.keys(log.detail).length > 0 ? JSON.stringify(log.detail, null, 2) : null,
    };
  });

  const scopeText = ws.client ? ws.client.name : "all clients";
  const fileStem = `audit-log_${ws.client ? ws.client.code : "all-clients"}_${todayISO(tz)}`;

  return (
    <>
      <PageHeader
        eyebrow={ws.client ? ws.client.name : "All clients"}
        title="Audit Log"
        description="Every upload, tie-out, classification, standing rule edit, QBO batch approval, adjustment decision, draft and client email, with who did it and when."
      />

      <Callout tone="idle" icon={<Lock />} title="Append-only: there is no edit or delete" className="mb-4">
        Entries are written by the app at the moment something happens. Nobody can change or remove one, on this page or
        anywhere else, and the database refuses updates and deletes on this table. A mistake is corrected by a new action,
        which is logged in turn.
      </Callout>

      <Section
        title="Entries"
        description={`Newest first, for ${scopeText} plus practice-wide entries such as settings changes. Times are ${tz}.`}
        bodyClassName="p-0"
      >
        <AuditTable rows={rows} timezone={tz} fileStem={fileStem} />
        {truncated ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/40 px-4 py-2.5 text-xs text-muted-foreground">
            <span>
              Showing the newest {rows.length.toLocaleString("en-US")} entries. Older entries are kept and are not shown yet.
            </span>
            {limit < MAX ? (
              <Link href={`/audit?n=${limit + STEP}`} className="font-semibold text-foreground underline underline-offset-2">
                Load {STEP.toLocaleString("en-US")} older entries
              </Link>
            ) : null}
          </div>
        ) : null}
      </Section>
    </>
  );
}
