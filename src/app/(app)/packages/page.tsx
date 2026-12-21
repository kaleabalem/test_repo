import { ArrowRight, CircleAlert, CircleCheck, CircleDashed, FileText, Layers, Mail } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";

import { EmptyState, PageHeader, Section } from "@/components/app/page-header";
import { Pill, type Tone } from "@/components/app/pill";
import { StatusPill } from "@/components/app/status-pill";
import { Button } from "@/components/ui/button";
import { loadCloseSnapshot } from "@/lib/close-data";
import { db } from "@/lib/db";
import type { Readiness } from "@/lib/engine/reports";
import { formatTimestamp, formatUsd, periodLabel, plural } from "@/lib/format";
import { loadPackagesOverview, type PackageCard } from "@/lib/services/packages";
import { cn } from "@/lib/utils";

import { BuildPackageButton } from "./build-button";

export const metadata: Metadata = { title: "Monthly Packages" };

interface Check {
  tone: Tone;
  label: string;
  detail: string;
}

/** The readiness checklist of one card: reconciled, open questions, unclassified dollars, reports on file. */
function checksOf(r: Readiness, month: string): Check[] {
  const reports =
    r.has_pnl && r.has_balance_sheet
      ? { tone: "ok" as Tone, detail: "Profit and Loss and Balance Sheet on file" }
      : r.has_pnl
        ? { tone: "bad" as Tone, detail: `No Balance Sheet uploaded for ${month}` }
        : r.has_balance_sheet
          ? { tone: "bad" as Tone, detail: `No Profit and Loss uploaded for ${month}` }
          : { tone: "bad" as Tone, detail: `No Profit and Loss or Balance Sheet uploaded for ${month}` };
  return [
    r.accounts_total === 0
      ? { tone: "idle", label: "Reconciled to $0.00", detail: "No included accounts" }
      : r.unreconciled.length === 0
        ? { tone: "ok", label: "Reconciled to $0.00", detail: `${r.accounts_reconciled} of ${plural(r.accounts_total, "account")}` }
        : {
            tone: "warn",
            label: "Reconciled to $0.00",
            detail: `${r.accounts_reconciled} of ${r.accounts_total}. Not yet: ${r.unreconciled.join(", ")}`,
          },
    r.open_questions === 0
      ? { tone: "ok", label: "Open client questions", detail: "None" }
      : {
          tone: "warn",
          label: "Open client questions",
          detail: `${r.open_questions} open, covering ${formatUsd(r.open_questions_cents)}${
            r.open_questions_draft > 0 ? ` (${r.open_questions_draft} drafted, not yet sent)` : ""
          }`,
        },
    r.unclassified_cents === 0 && r.unclassified_count === 0
      ? { tone: "ok", label: "Unclassified dollars", detail: "$0.00" }
      : {
          tone: "warn",
          label: "Unclassified dollars",
          detail: `${formatUsd(r.unclassified_cents)} in ${plural(r.unclassified_count, "held item")}`,
        },
    { ...reports, label: "Reports" },
  ];
}

const CHECK_ICON: Record<Tone, typeof CircleCheck> = {
  ok: CircleCheck,
  warn: CircleAlert,
  bad: CircleAlert,
  ai: CircleDashed,
  idle: CircleDashed,
};
const CHECK_TEXT: Record<Tone, string> = { ok: "text-ok", warn: "text-warn", bad: "text-bad", ai: "text-ai", idle: "text-idle" };

function Card({ card, period, timezone }: { card: PackageCard; period: string; timezone: string }) {
  const month = periodLabel(period, { long: true });
  const checks = checksOf(card.readiness, month);
  const ready = checks.every((c) => c.tone === "ok");
  const { pkg } = card;
  return (
    <article className="card-surface flex flex-col" data-card={card.combined ? "combined" : "entity"} data-entity={card.entity?.name ?? "Combined View"}>
      <header className="flex flex-wrap items-start justify-between gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <h3 className="flex items-center gap-1.5 text-sm font-semibold">
            {card.combined ? <Layers className="size-3.5 text-muted-foreground" aria-hidden /> : null}
            {card.combined ? "Combined View" : card.entity?.name}
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {card.combined
              ? `${card.entityNames.join(", ")}. Optional. The only place intercompany lines are eliminated.`
              : `${card.client.name}, ${month}`}
          </p>
        </div>
        <StatusPill status={card.closeStatus} />
      </header>

      <ul className="grid gap-2 px-4 py-3 text-[13px]">
        {checks.map((c) => {
          const Icon = CHECK_ICON[c.tone];
          return (
            <li key={c.label} className="flex items-start gap-2">
              <Icon className={cn("mt-0.5 size-3.5 shrink-0", CHECK_TEXT[c.tone])} aria-hidden />
              <span className="min-w-0">
                <span className="font-medium">{c.label}: </span>
                <span className="text-muted-foreground">{c.detail}</span>
              </span>
            </li>
          );
        })}
      </ul>

      {card.preliminarySends.length > 0 ? (
        <ul className="grid gap-1.5 border-t border-border px-4 py-2.5 text-xs" data-preliminary-receipts>
          {card.preliminarySends.map((s, i) => (
            <li key={s.email_log_id ?? `${s.sent_at}:${i}`} className="flex items-start gap-2" data-preliminary-receipt>
              <Mail className="mt-0.5 size-3.5 shrink-0 text-warn" aria-hidden />
              <span className="min-w-0">
                <span className="font-medium">Preliminary sent </span>
                <span className="font-mono">{formatTimestamp(s.sent_at, timezone)}</span>
                <span className="text-muted-foreground"> to </span>
                <span className="font-mono [overflow-wrap:anywhere] text-muted-foreground">
                  {s.to.join(", ")}
                  {s.cc.length > 0 ? `, cc ${s.cc.join(", ")}` : ""}
                </span>
                {s.status === "simulated" ? <span className="text-muted-foreground"> (simulated)</span> : null}
              </span>
            </li>
          ))}
          {pkg?.status === "sent" ? null : (
            <li className="pl-[22px] text-muted-foreground">A preliminary send informs the client only. The close is still open.</li>
          )}
        </ul>
      ) : null}

      <footer className="mt-auto flex flex-wrap items-center justify-between gap-3 border-t border-border px-4 py-3">
        <div className="min-w-0 text-xs">
          {pkg === null ? (
            <span className="text-muted-foreground">
              {ready
                ? "Ready to build."
                : "No package yet. It can be built now. Until every account is reconciled only a preliminary copy can be sent, and that leaves the close open."}
            </span>
          ) : pkg.status === "sent" ? (
            <div>
              <Pill tone="ok" solid>
                Sent
              </Pill>
              <span className="ml-2 text-muted-foreground">{formatTimestamp(pkg.sent_at, timezone)}</span>
              <div className="font-mono mt-1 break-all text-muted-foreground">
                To {pkg.to_emails.join(", ")}
                {pkg.cc_emails.length > 0 ? `, cc ${pkg.cc_emails.join(", ")}` : ""}
              </div>
            </div>
          ) : (
            <div>
              <Pill tone="idle">Draft</Pill>
              <span className="ml-2 text-muted-foreground">Last edited {formatTimestamp(pkg.updated_at, timezone)}</span>
            </div>
          )}
        </div>
        {pkg ? (
          <Button asChild size="sm" variant={pkg.status === "sent" ? "outline" : "default"} data-action="open-package">
            <Link href={`/packages/${pkg.id}`}>
              Open
              <ArrowRight />
            </Link>
          </Button>
        ) : (
          <BuildPackageButton
            clientId={card.client.id}
            entityId={card.entity?.id ?? null}
            period={period}
            label={card.combined ? "Build combined package" : "Build package"}
          />
        )}
      </footer>
    </article>
  );
}

const LOG_STATE: Record<"sent" | "simulated" | "failed", { tone: Tone; label: string }> = {
  sent: { tone: "ok", label: "Sent" },
  simulated: { tone: "idle", label: "Simulated" },
  failed: { tone: "bad", label: "Failed" },
};

export default async function PackagesPage() {
  const snap = await loadCloseSnapshot();
  const { ws } = snap;
  const period = ws.scope.period;
  const month = periodLabel(period, { long: true });
  const store = await db();
  const { groups, history } = await loadPackagesOverview(store, {
    period,
    clients: ws.clients,
    entities: ws.entities,
    accounts: ws.accounts,
    accountPeriods: snap.accountPeriods,
    closePeriods: snap.closePeriods,
    holds: snap.holds,
    questions: snap.questions,
  });
  const cards = groups.flatMap((g) => g.cards.filter((c) => !c.combined));
  const sent = cards.filter((c) => c.pkg?.status === "sent").length;
  const tz = ws.settings.timezone;

  return (
    <>
      <PageHeader
        eyebrow={month}
        title="Monthly Packages"
        description={
          cards.length === 0
            ? "Add a client and its entities to build a monthly financial package."
            : `${sent} of ${plural(cards.length, "entity package", "entity packages")} sent for ${month}. A package is built from the uploaded Profit and Loss and Balance Sheet, and nothing is emailed until you approve it.`
        }
      />

      {cards.length === 0 ? (
        <Section>
          <EmptyState
            icon={<FileText />}
            title="No entities in scope"
            description="Choose a client in the top bar, or add a client and its entities in Clients."
          />
        </Section>
      ) : (
        <div className="grid gap-8">
          {groups
            .filter((g) => g.cards.length > 0 || g.excluded.length > 0)
            .map((g) => (
              <section key={g.client.id} aria-label={g.client.name}>
                <h2 className="mb-3 text-sm font-semibold">{g.client.name}</h2>
                <div className="grid gap-4 lg:grid-cols-2 2xl:grid-cols-3">
                  {g.cards.map((card) => (
                    <Card key={card.key} card={card} period={period} timezone={tz} />
                  ))}
                </div>
                {g.excluded.length > 0 ? (
                  <ul className="mt-3 grid gap-1 text-xs text-muted-foreground">
                    {g.excluded.map((e) => (
                      <li key={e.id} className="flex flex-wrap items-center gap-2">
                        <Pill tone="idle">Excluded</Pill>
                        <span>
                          <span className="font-medium text-foreground">{e.name}</span>
                          {e.reason ? `: ${e.reason.trim().replace(/\.+$/, "")}.` : "."} Shown here, never packaged and never part of the Combined View.
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </section>
            ))}
        </div>
      )}

      <Section
        className="mt-8"
        title="Sent history"
        description="Every package email, newest first, from the email log. A preliminary send informed the client and left the close open. A simulated send was recorded without an email provider, so nothing left the app."
      >
        {history.length === 0 ? (
          <EmptyState icon={<Mail />} title="No package has been sent yet" description="Sent packages appear here with their timestamp and recipients." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px] text-left text-xs">
              <thead className="border-b border-border text-[11px] text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 font-medium">Sent</th>
                  <th className="px-3 py-2 font-medium">Client</th>
                  <th className="px-3 py-2 font-medium">Subject and attachment</th>
                  <th className="px-3 py-2 font-medium">Recipients</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 font-medium">Approved by</th>
                  <th className="px-4 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {history.map((h) => (
                  <tr key={h.log.id} data-history-row>
                    <td className="num px-4 py-2 align-top whitespace-nowrap">{formatTimestamp(h.log.sent_at, tz)}</td>
                    <td className="px-3 py-2 align-top whitespace-nowrap">{h.clientName}</td>
                    <td className="max-w-[300px] px-3 py-2 align-top">
                      <div className="font-medium">{h.log.subject}</div>
                      <div className="font-mono mt-0.5 break-all text-muted-foreground">{h.log.attachment_names.join(", ") || "No attachment"}</div>
                    </td>
                    <td className="font-mono max-w-[240px] px-3 py-2 align-top break-all text-muted-foreground">
                      {h.log.to_emails.join(", ")}
                      {h.log.cc_emails.length > 0 ? <span className="block">cc {h.log.cc_emails.join(", ")}</span> : null}
                    </td>
                    <td className="px-3 py-2 align-top whitespace-nowrap">
                      <Pill tone={LOG_STATE[h.log.status].tone}>{LOG_STATE[h.log.status].label}</Pill>
                      {h.preliminary ? (
                        <Pill tone="warn" className="ml-1">
                          Preliminary
                        </Pill>
                      ) : null}
                      {h.log.error ? <div className="mt-1 max-w-[200px] text-bad">{h.log.error}</div> : null}
                    </td>
                    <td className="px-3 py-2 align-top whitespace-nowrap text-muted-foreground">{h.log.approved_by}</td>
                    <td className="px-4 py-2 text-right align-top">
                      {h.packageId ? (
                        <Button asChild variant="ghost" size="xs">
                          <Link href={`/packages/${h.packageId}`}>Open</Link>
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
    </>
  );
}
