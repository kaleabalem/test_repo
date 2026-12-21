import { AppShell } from "@/components/app/app-shell";
import { requireUser } from "@/lib/auth";
import { loadCloseSnapshot } from "@/lib/close-data";
import { db } from "@/lib/db";
import { isDemoMode } from "@/lib/env";
import { addMonths } from "@/lib/format";
import { currentClosePeriod } from "@/lib/scope";

// Every page reads live data for the signed-in user. Nothing is prerendered or shared between users.
export const dynamic = "force-dynamic";
// Applies to every signed-in page and its server actions. Claude work is done in
// time-boxed, resumable steps (40 seconds each), so one request never needs longer.
export const maxDuration = 60;

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  const snap = await loadCloseSnapshot();
  const { ws } = snap;
  const store = await db();
  const adjustments = await store.list("proposed_adjustments", {
    where: { entity_id: ws.entityIds, period: ws.scope.period, status: "proposed" },
  });

  // The switcher offers the current month back through the last 18, plus the month in scope.
  const latest = addMonths(currentClosePeriod(ws.settings.timezone), 1);
  const periods = Array.from({ length: 19 }, (_, i) => addMonths(latest, -i));
  if (!periods.includes(ws.scope.period)) periods.push(ws.scope.period);
  periods.sort((a, b) => b.localeCompare(a));

  return (
    <AppShell
      user={{ name: user.name, email: user.email, role: user.role }}
      clients={ws.registry.clients.filter((c) => !c.is_archived).map((c) => ({ id: c.id, name: c.name, code: c.code }))}
      scope={ws.scope}
      periods={periods}
      musicEnabled={ws.musicEnabled}
      counts={{ ...snap.counts, adjustments: adjustments.length }}
      demo={isDemoMode()}
      blockers={snap.blockers.slice(0, 8).map((b) => ({ id: b.id, title: b.title, href: b.href, severity: b.severity }))}
    >
      {children}
    </AppShell>
  );
}
