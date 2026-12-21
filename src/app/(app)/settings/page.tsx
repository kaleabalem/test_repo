import { Sparkles } from "lucide-react";
import type { Metadata } from "next";

import { EmptyState, PageHeader, Section } from "@/components/app/page-header";
import { Pill } from "@/components/app/pill";
import { requireUser } from "@/lib/auth";
import { loadRegistry, loadSettings } from "@/lib/data";
import { db } from "@/lib/db";
import { emailProviderLabel } from "@/lib/email";
import { anthropicConfigured, deepModel, fastModel, isDemoMode, resendConfigured, runMode } from "@/lib/env";
import { formatDate, periodLabel, plural } from "@/lib/format";
import { formatCost } from "@/lib/llm/pricing";
import { currentClosePeriod } from "@/lib/scope";
import { cn } from "@/lib/utils";

import { ResetDemoButton } from "./reset-demo";
import { SettingsForm } from "./settings-form";
import { SystemCheck } from "./system-check";
import { monthlyCostSeries, summarizeUsage, TASK_LABEL, type UsageTotals } from "./usage";
import { UsageChart } from "./usage-chart";

export const metadata: Metadata = { title: "Settings" };

const SUBHEAD = "text-[11px] font-semibold tracking-wide text-muted-foreground uppercase";
const TH = "px-3 py-2 text-left text-[11px] font-semibold tracking-wide text-muted-foreground uppercase whitespace-nowrap";
const NUM_TH = cn(TH, "text-right");
const NUM_TD = "num px-3 py-2 text-right";

const tokens = (n: number) => n.toLocaleString("en-US");

function TotalsCells({ t, strong = false }: { t: UsageTotals; strong?: boolean }) {
  return (
    <>
      <td className={NUM_TD}>{tokens(t.calls)}</td>
      <td className={NUM_TD}>{tokens(t.input_tokens)}</td>
      <td className={NUM_TD}>{tokens(t.output_tokens)}</td>
      <td className={NUM_TD}>{tokens(t.cache_read_tokens)}</td>
      <td className={NUM_TD}>{tokens(t.cache_write_tokens)}</td>
      <td className={cn(NUM_TD, "pr-4", strong ? "font-semibold" : "font-medium")}>{formatCost(t.cost_micros)}</td>
    </>
  );
}

function TotalsHead() {
  return (
    <>
      <th className={NUM_TH}>Calls</th>
      <th className={NUM_TH}>Input</th>
      <th className={NUM_TH}>Output</th>
      <th className={NUM_TH}>Cache read</th>
      <th className={NUM_TH}>Cache write</th>
      <th className={cn(NUM_TH, "pr-4")}>Cost</th>
    </>
  );
}

export default async function SettingsPage() {
  const user = await requireUser();
  const [settings, registry, store] = await Promise.all([loadSettings(), loadRegistry(), db()]);
  const [users, usageRows] = await Promise.all([store.list("users", { orderBy: "full_name" }), store.list("llm_usage")]);

  const demo = isDemoMode();
  const mode = runMode();
  const claude = anthropicConfigured();
  const canEdit = user.role === "principal";

  const usage = summarizeUsage(usageRows, {
    clientName: (id) => registry.clientById.get(id)?.name,
    clientOfEntity: (id) => registry.entityById.get(id)?.client_id,
  });
  const closeMonth = currentClosePeriod(settings.timezone);
  const latest = usage.months[0]?.period ?? closeMonth;
  const series = monthlyCostSeries(usage.months, latest > closeMonth ? latest : closeMonth);

  return (
    <>
      <PageHeader
        title="Settings"
        description="Practice-wide settings, who has access, what is connected and what Claude has cost. Client, entity and account settings live under Clients and Entities."
      />

      <div className="space-y-6">
        <Section title="Practice" description="These apply to every client.">
          <SettingsForm settings={settings} canEdit={canEdit} suggestedDigestEmail={canEdit ? user.email : undefined} />
        </Section>

        <div className="grid items-start gap-6 xl:grid-cols-2">
          <Section
            title="Team and access"
            description={plural(users.filter((u) => u.is_active).length, "person", "people") + " can sign in"}
            actions={<Pill tone="idle">Invite only</Pill>}
          >
            <div className="scroll-thin overflow-x-auto">
              <table className="w-full min-w-[460px] border-collapse text-[13px]">
                <thead>
                  <tr className="border-b border-border">
                    <th className={cn(TH, "pl-4")}>Name</th>
                    <th className={TH}>Email</th>
                    <th className={TH}>Role</th>
                    <th className={cn(TH, "pr-4")}>Added</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {users.map((u) => (
                    <tr key={u.id} className={cn(!u.is_active && "text-muted-foreground")}>
                      <td className="px-3 py-2.5 pl-4 font-medium">
                        {u.full_name || "No name on file"}
                        {u.id === user.id ? <span className="ml-2 text-[11px] font-normal text-muted-foreground">you</span> : null}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap text-muted-foreground">{u.email}</td>
                      <td className="px-3 py-2.5">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <Pill tone="idle">{u.role === "principal" ? "Principal" : "Staff"}</Pill>
                          {!u.is_active ? <Pill tone="idle">Deactivated</Pill> : null}
                        </span>
                      </td>
                      <td className="num px-3 py-2.5 pr-4 text-muted-foreground">{formatDate(u.created_at, { year: true })}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="space-y-2 border-t border-border px-4 py-3 text-[13px] text-muted-foreground">
              <p>
                Access is invite-only. Only an email on the allowlist can sign in, there is no public sign-up, and nobody is
                added from this page.
              </p>
              <p>
                To invite someone, follow the steps in <span className="num text-xs text-foreground">DEPLOY.md</span>: their
                email goes on the allowlist first, then they can sign in.
              </p>
              {demo ? <p>Demo mode has no login: everyone who opens the demo is this one fictional user.</p> : null}
            </div>
          </Section>

          <Section title="Integrations" description="What this deployment is connected to. Keys and secrets are never shown.">
            <ul className="divide-y divide-border">
              <IntegrationRow
                name="Run mode"
                status={<Pill tone={mode === "supabase" ? "ok" : "idle"}>{mode === "supabase" ? "Supabase" : "Demo"}</Pill>}
                detail={
                  mode === "supabase"
                    ? "Sign-in required, row-level security on every table, statements in private storage."
                    : "Seeded sample data held in memory, with no login. Not for real client books."
                }
              />
              <IntegrationRow
                name="Claude"
                status={
                  <Pill tone={claude ? "ok" : "warn"} dot>
                    {claude ? "Configured" : "Not configured"}
                  </Pill>
                }
                detail={
                  claude ? (
                    <>
                      Extraction and bulk classification use <span className="num text-xs">{fastModel()}</span>. Tie-outs,
                      settlement audits and commentary use <span className="num text-xs">{deepModel()}</span>.
                    </>
                  ) : (
                    "No API key is set, so the app runs on its rules engine alone: no PDF parsing by Claude and no drafted commentary. Nothing is guessed in its place."
                  )
                }
              />
              <IntegrationRow
                name="Email"
                status={<Pill tone={resendConfigured() ? "ok" : "idle"}>{resendConfigured() ? "Connected" : "Simulated"}</Pill>}
                detail={
                  <>
                    Provider: {emailProviderLabel()}. Email leaves only after an explicit approval click
                    {resendConfigured() ? "." : ", and while it is simulated it is logged, not delivered."}
                  </>
                }
              />
            </ul>
          </Section>
        </div>

        <Section
          title="System check"
          description="One live test of each connection on this deployment. Keys and secrets are never shown."
        >
          <SystemCheck digestEmail={settings.digest_email?.trim() || null} canRun={canEdit} />
        </Section>

        <div id="usage" className="scroll-mt-20">
          <Section
            title={
              <span className="flex items-center gap-2">
                <Sparkles className="size-4 text-ai" />
                Claude usage
              </span>
            }
            description="Tokens and cost for every Claude call, across all clients, grouped by the close month the work was for. Input, output and cache columns are token counts."
            actions={
              usageRows.length > 0 ? (
                <Pill tone="ai" className="num">
                  {formatCost(usage.total.cost_micros)} over {plural(usage.total.calls, "call")}
                </Pill>
              ) : null
            }
          >
            {usageRows.length === 0 ? (
              <EmptyState
                icon={<Sparkles />}
                title="No Claude calls yet"
                description="Usage appears here once a statement is parsed, lines are classified or commentary is drafted."
              />
            ) : (
              <>
                <div className="grid divide-y divide-border lg:grid-cols-[minmax(0,2fr)_minmax(0,5fr)] lg:divide-x lg:divide-y-0">
                  <div className="px-4 py-4">
                    <h3 className={SUBHEAD}>Cost by close month</h3>
                    <p className="mt-0.5 mb-3 text-xs text-muted-foreground">
                      {periodLabel(series[0].period)} to {periodLabel(series[series.length - 1].period)}, US dollars
                    </p>
                    <UsageChart data={series} />
                  </div>
                  <div className="min-w-0">
                    <h3 className={cn(SUBHEAD, "px-4 pt-4 pb-1")}>By task</h3>
                    <div className="scroll-thin overflow-x-auto">
                      <table className="w-full min-w-[600px] border-collapse text-[13px]">
                        <thead>
                          <tr className="border-b border-border">
                            <th className={cn(TH, "pl-4")}>Task</th>
                            <TotalsHead />
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border">
                          {usage.tasks.map((t) => (
                            <tr key={t.task}>
                              <td className="px-3 py-2 pl-4">
                                <div className="font-medium">{TASK_LABEL[t.task]}</div>
                                <div className="num text-[11px] text-muted-foreground">{t.models.join(", ")}</div>
                              </td>
                              <TotalsCells t={t} />
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>

                <div className="border-t border-border">
                  <h3 className={cn(SUBHEAD, "px-4 pt-4 pb-1")}>By client and month</h3>
                  <div className="scroll-thin overflow-x-auto">
                    <table className="w-full min-w-[760px] border-collapse text-[13px]">
                      <thead>
                        <tr className="border-b border-border">
                          <th className={cn(TH, "pl-4")}>Close month</th>
                          <th className={TH}>Client</th>
                          <TotalsHead />
                        </tr>
                      </thead>
                      {usage.months.map((m) => (
                        <tbody key={m.period} className="border-b border-border">
                          {m.clients.map((c, i) => (
                            <tr key={c.client_id ?? "none"} className={cn(i > 0 && "border-t border-border/60")}>
                              <td className="num px-3 py-2 pl-4 font-medium">{i === 0 ? periodLabel(m.period) : ""}</td>
                              <td className={cn("px-3 py-2", c.client_id === null && "text-muted-foreground")}>{c.client_name}</td>
                              <TotalsCells t={c} />
                            </tr>
                          ))}
                          {m.clients.length > 1 ? (
                            <tr className="border-t border-border/60 bg-muted/50">
                              <td className="px-3 py-2 pl-4" />
                              <td className="px-3 py-2 text-xs font-medium text-muted-foreground">{periodLabel(m.period)} total</td>
                              <TotalsCells t={m} strong />
                            </tr>
                          ) : null}
                        </tbody>
                      ))}
                      <tfoot>
                        <tr>
                          <td className="px-3 py-2.5 pl-4 font-semibold" colSpan={2}>
                            All months, all clients
                          </td>
                          <TotalsCells t={usage.total} strong />
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                </div>
              </>
            )}
          </Section>
        </div>

        {demo && canEdit ? (
          <Section title="Demo data" description="This deployment runs on seeded sample data.">
            <div className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between">
              <p className="max-w-2xl text-[13px] text-muted-foreground">
                Reset loads the original sample data again and discards every change made in the demo. It is only offered in
                demo mode and does not exist against real client data.
              </p>
              <ResetDemoButton />
            </div>
          </Section>
        ) : null}
      </div>
    </>
  );
}

function IntegrationRow({ name, status, detail }: { name: string; status: React.ReactNode; detail: React.ReactNode }) {
  return (
    <li className="px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium">{name}</span>
        {status}
      </div>
      <p className="mt-1 text-[13px] text-muted-foreground">{detail}</p>
    </li>
  );
}
