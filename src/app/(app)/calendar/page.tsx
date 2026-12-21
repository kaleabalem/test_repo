import { ChevronLeft, ChevronRight } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";

import { PageHeader, Section } from "@/components/app/page-header";
import { Pill } from "@/components/app/pill";
import { Button } from "@/components/ui/button";
import { loadCloseSnapshot } from "@/lib/close-data";
import { db } from "@/lib/db";
import type { AppSettings, EmailLog } from "@/lib/db/types";
import { emailProviderLabel } from "@/lib/email";
import { addMonths, formatTimestamp, periodLabel, periodOf, plural, todayISO } from "@/lib/format";
import { previewDigest, type DigestPreview } from "@/lib/services/digest";

import { CalendarView } from "./calendar-view";
import { buildEntries, dayLabel, eventsInScope, monthWeeks, timezoneLabel } from "./model";
import { SendDigestButton } from "./send-digest-button";

export const metadata: Metadata = { title: "Calendar" };

const MONTH = /^(20\d{2}|2100)-(0[1-9]|1[0-2])$/;

const FREQUENCY_LABEL: Record<AppSettings["digest_frequency"], string> = {
  off: "Off",
  daily: "Every day",
  weekly: "Weekly, on Mondays",
};

function DigestPanel({ preview, lastSent, timezone }: { preview: DigestPreview | null; lastSent: EmailLog | null; timezone: string }) {
  const settings = preview?.settings ?? null;
  const digest = preview?.digest ?? null;
  const address = settings?.digest_email?.trim() || null;
  const frequency = settings?.digest_frequency ?? "off";

  return (
    <Section
      title="Digest"
      description="A reminder email to the practice's own address. It never goes to a client."
      actions={
        <Link href="/settings" className="text-xs font-medium text-muted-foreground hover:text-foreground">
          Change in Settings
        </Link>
      }
    >
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 px-4 py-3 text-[13px]">
        <dt className="text-muted-foreground">Frequency</dt>
        <dd className="font-medium">
          {FREQUENCY_LABEL[frequency]}
          {frequency === "off" ? <span className="font-normal text-muted-foreground"> (you can still send it by hand)</span> : null}
        </dd>
        <dt className="text-muted-foreground">Sent to</dt>
        <dd className="truncate font-medium" title={address ?? undefined}>
          {address ?? <span className="font-normal text-muted-foreground">No address set</span>}
        </dd>
        <dt className="text-muted-foreground">Delivery</dt>
        <dd>{emailProviderLabel()}</dd>
        <dt className="text-muted-foreground">Last sent</dt>
        <dd>
          {lastSent ? (
            <>
              {formatTimestamp(lastSent.sent_at, timezone)}
              <span className="text-muted-foreground">
                {" "}
                ({lastSent.status}, {lastSent.approved_by})
              </span>
            </>
          ) : (
            <span className="text-muted-foreground">Never</span>
          )}
        </dd>
      </dl>

      <div className="border-t border-border px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-semibold">Today&apos;s digest</h3>
          {preview ? (
            <span className="text-[11px] text-muted-foreground">
              {periodLabel(preview.period)} close, every client
            </span>
          ) : null}
        </div>
        {digest ? (
          <>
            <div className="mt-2 flex flex-wrap gap-1.5">
              <Pill tone={digest.counts.overdue > 0 ? "bad" : "idle"}>{digest.counts.overdue} overdue</Pill>
              <Pill tone={digest.counts.missing > 0 ? "bad" : "idle"}>{plural(digest.counts.missing, "missing statement")}</Pill>
              <Pill tone={digest.counts.unanswered > 0 ? "warn" : "idle"}>{digest.counts.unanswered} unanswered</Pill>
              <Pill tone="idle">{digest.counts.other} other</Pill>
            </div>
            <pre
              className="scroll-thin mt-2 max-h-96 overflow-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap"
              tabIndex={0}
              aria-label="Digest preview"
            >
              {`Subject: ${digest.subject}\n\n${digest.body}`}
            </pre>
          </>
        ) : (
          <p className="mt-2 text-[13px] text-muted-foreground">
            Nothing to report today: no overdue reconciliations, missing statements, unanswered client items or other blockers. No
            digest would be sent.
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/40 px-4 py-3">
        <p className="min-w-0 flex-1 text-xs text-muted-foreground">
          {!address
            ? "Set a digest address in Settings to send it."
            : !digest
              ? "There is nothing to send today."
              : `Sends this text to ${address} only.`}
        </p>
        <SendDigestButton disabled={!address || !digest} />
      </div>
    </Section>
  );
}

export default async function CalendarPage({ searchParams }: { searchParams: Promise<{ month?: string | string[] }> }) {
  const params = await searchParams;
  const snap = await loadCloseSnapshot();
  const { ws } = snap;
  const timezone = ws.settings.timezone;
  const today = todayISO(timezone);
  const thisMonth = periodOf(today);

  const requested = Array.isArray(params.month) ? params.month[0] : params.month;
  const month = requested && MONTH.test(requested) ? requested : thisMonth;
  const weeks = monthWeeks(month);
  const from = weeks[0][0];
  const to = weeks[weeks.length - 1][6];

  const store = await db();
  const [events, preview, digestLogs] = await Promise.all([
    store.list("calendar_events", { orderBy: "event_date" }),
    previewDigest(store),
    store.list("email_logs", { where: { kind: "digest" }, orderBy: "sent_at", ascending: false, limit: 1 }),
  ]);

  const clientIds = new Set(ws.clients.map((c) => c.id));
  const entityIds = new Set(ws.entities.map((e) => e.id));
  const scoped = eventsInScope(events, clientIds, entityIds);
  const entries = buildEntries({
    from,
    to,
    today,
    clients: ws.clients,
    entities: ws.includedEntities,
    accounts: ws.includedAccounts,
    accountPeriods: snap.accountPeriods,
    closePeriods: snap.closePeriods,
    events: scoped,
  });

  const monthLabel = periodLabel(month, { long: true });
  const prev = addMonths(month, -1);
  const next = addMonths(month, 1);

  return (
    <>
      <PageHeader
        eyebrow={`Today is ${dayLabel(today, { year: true })} in ${timezoneLabel(timezone)}`}
        title="Calendar"
        description="Statement closes, reconciliation deadlines, package dates and tax or reporting milestones. Every date follows the practice timezone."
        actions={
          <>
            {month !== thisMonth ? (
              <Button asChild variant="outline" className="bg-card">
                <Link href="/calendar">Today</Link>
              </Button>
            ) : null}
            <div className="flex items-center gap-0.5 rounded-lg border border-border bg-card p-0.5">
              {MONTH.test(prev) ? (
                <Button asChild variant="ghost" size="icon-sm">
                  <Link href={`/calendar?month=${prev}`} aria-label={`Show ${periodLabel(prev, { long: true })}`}>
                    <ChevronLeft />
                  </Link>
                </Button>
              ) : null}
              <span className="min-w-32 px-1 text-center text-sm font-semibold" aria-live="polite">
                {monthLabel}
              </span>
              {MONTH.test(next) ? (
                <Button asChild variant="ghost" size="icon-sm">
                  <Link href={`/calendar?month=${next}`} aria-label={`Show ${periodLabel(next, { long: true })}`}>
                    <ChevronRight />
                  </Link>
                </Button>
              ) : null}
            </div>
          </>
        }
      />

      <CalendarView
        month={month}
        monthLabel={monthLabel}
        today={today}
        weeks={weeks}
        entries={entries}
        milestones={scoped.map((e) => ({
          id: e.id,
          title: e.title,
          event_date: e.event_date,
          kind: e.kind,
          recurrence: e.recurrence,
          client_id: e.client_id,
          entity_id: e.entity_id,
          notes: e.notes,
        }))}
        clients={ws.clients.map((c) => ({ id: c.id, name: c.name, code: c.code }))}
        entities={ws.entities.map((e) => ({ id: e.id, client_id: e.client_id, name: e.short_name, excluded: e.is_excluded }))}
        scope={ws.scope}
        showClientCode={ws.clients.length > 1}
        aside={<DigestPanel preview={preview} lastSent={digestLogs[0] ?? null} timezone={timezone} />}
      />
    </>
  );
}
