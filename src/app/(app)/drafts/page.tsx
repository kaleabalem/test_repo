import { ArrowRight, History, Lock } from "lucide-react";
import type { Metadata } from "next";

import { Mask, Money } from "@/components/app/money";
import { EmptyState, PageHeader, Section, StatCard } from "@/components/app/page-header";
import { Callout, Pill } from "@/components/app/pill";
import { loadWorkspace } from "@/lib/data";
import { db } from "@/lib/db";
import type { ChangeLog, DraftSnapshot, DraftSnapshotLine } from "@/lib/db/types";
import { diffDrafts, totalsByCategory, type ChangeDraft } from "@/lib/engine/drafts";
import { UNCLASSIFIED } from "@/lib/engine/rules";
import { formatDate, formatTimestamp, periodLabel, plural } from "@/lib/format";
import { categorize, lineSources, loadDraftInputs, type LineSource } from "@/lib/services/drafts";
import { cn } from "@/lib/utils";

import { EntityPicker, SaveDraftButton } from "./draft-controls";
import { TotalsComparison, type DraftColumn } from "./totals-comparison";

export const metadata: Metadata = { title: "Versioned Drafts" };

/** A change log row, saved or not yet saved, in the shape the tables below read. */
type Change = Pick<
  ChangeLog,
  "line_key" | "txn_date" | "description" | "amount_cents" | "old_category" | "new_category" | "old_bucket" | "new_bucket"
>;

function countsByCategory(lines: Pick<DraftSnapshotLine, "category">[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const l of lines) counts[l.category] = (counts[l.category] ?? 0) + 1;
  return counts;
}

function sameTotals(a: Record<string, number>, b: Record<string, number>): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) if ((a[k] ?? 0) !== (b[k] ?? 0)) return false;
  return true;
}

export default async function DraftsPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const wanted = (await searchParams).entity;
  const ws = await loadWorkspace();
  const store = await db();
  const period = ws.scope.period;
  const tz = ws.settings.timezone;
  const entities = ws.includedEntities;

  if (entities.length === 0) {
    return (
      <>
        <PageHeader eyebrow={periodLabel(period, { long: true })} title="Versioned Drafts" />
        <Section>
          <EmptyState
            icon={<History />}
            title="No entity to draft"
            description="There is no included entity in the current scope. Excluded entities take no part in a close and have no drafts."
          />
        </Section>
      </>
    );
  }

  // Draft counts for the picker. The detail below is read for one entity only.
  const allSnapshots = await store.list("draft_snapshots", { where: { entity_id: ws.entityIds, period } });
  const draftCount = (entityId: string) => allSnapshots.filter((s) => s.entity_id === entityId).length;
  const entity =
    entities.find((e) => e.id === wanted) ?? entities.find((e) => draftCount(e.id) > 0) ?? entities[0];

  const snapshots = allSnapshots.filter((s) => s.entity_id === entity.id).sort((a, b) => a.draft_no - b.draft_no);
  const [snapshotLines, changeLogs, inputs] = await Promise.all([
    snapshots.length > 0
      ? store.list("draft_snapshot_lines", { where: { entity_id: entity.id, snapshot_id: snapshots.map((s) => s.id) } })
      : [],
    store.list("change_logs", { where: { entity_id: entity.id, period } }),
    loadDraftInputs(store, entity.id, period),
  ]);

  const linesOf = (snapshot: DraftSnapshot) => snapshotLines.filter((l) => l.snapshot_id === snapshot.id);
  const current = categorize(inputs);
  const sources = lineSources(inputs);
  const latest = snapshots.at(-1) ?? null;
  // What the next draft would write to the change log. A preview only: nothing is stored until it is saved.
  const pending: Change[] = (latest ? diffDrafts(entity.id, period, linesOf(latest), current) : []).map(
    (c: ChangeDraft) => ({
      line_key: c.line_key,
      txn_date: c.txn_date,
      description: c.description,
      amount_cents: c.amount_cents,
      old_category: c.old_category,
      new_category: c.new_category,
      old_bucket: c.old_bucket ?? "",
      new_bucket: c.new_bucket ?? "",
    }),
  );
  const nextNo = (latest?.draft_no ?? 0) + 1;

  // Totals are summed from each draft's own lines, then checked against what was stored at save time.
  const columns: DraftColumn[] = snapshots.map((s) => {
    const lines = linesOf(s);
    return {
      key: s.id,
      name: `Draft ${s.draft_no}`,
      label: s.label,
      saved: true,
      lineCount: lines.length,
      totals: totalsByCategory(lines),
      counts: countsByCategory(lines),
    };
  });
  const mismatched = snapshots.filter((s, i) => !sameTotals(s.totals, columns[i].totals) || s.line_count !== columns[i].lineCount);
  if (current.length > 0) {
    columns.push({
      key: "current",
      name: "Current, not saved",
      label: "",
      saved: false,
      lineCount: current.length,
      totals: totalsByCategory(current),
      counts: countsByCategory(current),
    });
  }
  const savedColumns = columns.filter((c) => c.saved);
  const defaultTo = savedColumns.at(-1)?.key ?? columns.at(-1)?.key ?? "";
  const defaultFrom = savedColumns.length >= 2 ? savedColumns[savedColumns.length - 2].key : (columns[0]?.key ?? "");
  const defaultToKey = savedColumns.length >= 2 ? defaultTo : (columns.at(-1)?.key ?? "");

  const snapshotById = new Map(snapshots.map((s) => [s.id, s]));
  const byDateThenText = (a: Change, b: Change) =>
    a.txn_date.localeCompare(b.txn_date) || a.description.localeCompare(b.description);
  const logGroups = snapshots
    .slice(1)
    .map((to, i) => {
      const rows = changeLogs.filter((c) => c.to_snapshot_id === to.id).sort(byDateThenText);
      const from = snapshotById.get(rows[0]?.from_snapshot_id ?? "") ?? snapshots[i];
      return { from, to, rows };
    })
    .reverse();
  const changesInto = (snapshot: DraftSnapshot) => changeLogs.filter((c) => c.to_snapshot_id === snapshot.id).length;

  const excludedAccounts = [...inputs.accountById.values()].filter((a) => a.is_excluded);
  const unclassifiedNow = current.filter((l) => l.category === UNCLASSIFIED).length;
  const clientCode = ws.registry.clientById.get(entity.client_id)?.code ?? "";
  const pickerEntities = entities.map((e) => ({
    id: e.id,
    name: ws.scope.clientId === null ? `${e.name} (${ws.registry.clientById.get(e.client_id)?.code ?? ""})` : e.name,
    drafts: draftCount(e.id),
  }));

  return (
    <>
      <PageHeader
        eyebrow={periodLabel(period, { long: true })}
        title="Versioned Drafts"
        description="A draft freezes how every statement line of one entity and month is categorized. Each new draft is compared with the one before it, line by line, so you can see exactly what moved."
        actions={
          <>
            <EntityPicker entities={pickerEntities} value={entity.id} />
            <SaveDraftButton
              entityId={entity.id}
              entityName={entity.name}
              period={period}
              periodText={periodLabel(period, { long: true })}
              nextNo={nextNo}
              lineCount={current.length}
              previousNo={latest?.draft_no ?? null}
              changedSincePrevious={pending.length}
            />
          </>
        }
      />

      <Callout tone="idle" icon={<Lock />} title="Drafts are frozen once saved" className="mb-4">
        A saved draft and its change log are never edited or deleted. To record a newer state, save the next draft. Saving
        a draft changes nothing in QBO and posts nothing.
      </Callout>

      {mismatched.length > 0 ? (
        <Callout tone="bad" title="Stored totals do not match the draft lines" className="mb-4">
          {mismatched.map((s) => `Draft ${s.draft_no}`).join(", ")}: the totals or line count stored when the draft was
          saved differ from the sum of its lines. The figures on this page are summed from the lines themselves.
        </Callout>
      ) : null}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <StatCard
          label="Drafts saved"
          value={snapshots.length}
          hint={
            latest
              ? `Draft ${latest.draft_no} saved ${formatTimestamp(latest.created_at, tz)}`
              : `None yet for ${entity.short_name}, ${periodLabel(period)}`
          }
        />
        <StatCard
          label="Statement lines now"
          value={current.length}
          hint={
            current.length === 0
              ? "No statement uploaded for this month yet"
              : `${unclassifiedNow === 0 ? "None" : unclassifiedNow} in ${UNCLASSIFIED}${
                  excludedAccounts.length > 0
                    ? `. ${plural(excludedAccounts.length, "excluded account")} left out`
                    : ""
                }`
          }
        />
        <StatCard
          label={latest ? `Changed since Draft ${latest.draft_no}` : "Changed since last draft"}
          value={latest ? pending.length : "0"}
          tone={latest ? (pending.length > 0 ? "warn" : "ok") : undefined}
          hint={
            !latest
              ? "Nothing to compare against until Draft 1 is saved"
              : pending.length > 0
                ? `Not in the change log until you save Draft ${nextNo}`
                : `The books match Draft ${latest.draft_no} line for line`
          }
        />
      </div>

      <div className="mt-6 space-y-6">
        <Section
          title={
            <span className="flex flex-wrap items-center gap-2">
              Drafts for {entity.name}
              {ws.scope.clientId === null && clientCode ? (
                <span className="num text-[11px] font-medium text-muted-foreground">{clientCode}</span>
              ) : null}
            </span>
          }
          description={`${periodLabel(period, { long: true })}. One entity at a time: drafts never mix entities.`}
        >
          {snapshots.length === 0 ? (
            <EmptyState
              icon={<History />}
              title={`No drafts yet for ${periodLabel(period, { long: true })}`}
              description={
                current.length === 0
                  ? `There are no statement lines for ${entity.short_name} in this month. Upload a statement first, then save Draft 1.`
                  : `Save Draft 1 to freeze how the ${current.length.toLocaleString("en-US")} statement lines are categorized today. Later drafts are compared against it.`
              }
            />
          ) : (
            <>
            {/* Phones: one block per draft. */}
            <ul className="divide-y divide-border md:hidden">
              {[...snapshots].reverse().map((s, i) => {
                const n = changesInto(s);
                return (
                  <li key={s.id} className="space-y-1 px-4 py-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="num text-sm font-semibold">Draft {s.draft_no}</span>
                      {i === 0 ? <Pill tone="idle">Latest</Pill> : null}
                      <span className="text-sm">{s.label || <span className="text-muted-foreground">No label</span>}</span>
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {s.created_by}, {formatTimestamp(s.created_at, tz)}
                    </div>
                    <div className="text-xs">
                      <span className="num">{plural(linesOf(s).length, "line")}</span>
                      {", "}
                      {s.id === snapshots[0].id ? (
                        <span className="text-muted-foreground">first draft, nothing to compare against</span>
                      ) : n === 0 ? (
                        <span className="text-muted-foreground">no lines changed from the draft before</span>
                      ) : (
                        <a href={`#changes-${s.id}`} className="font-medium underline underline-offset-2">
                          {plural(n, "line")} changed from the draft before
                        </a>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
            <div className="scroll-thin hidden overflow-x-auto md:block">
              <table className="w-full min-w-[680px] text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-xs font-medium text-muted-foreground">
                    <th className="px-4 py-2 font-medium">Draft</th>
                    <th className="px-3 py-2 font-medium">Label</th>
                    <th className="px-3 py-2 font-medium">Created by</th>
                    <th className="px-3 py-2 font-medium">When</th>
                    <th className="px-3 py-2 text-right font-medium">Lines</th>
                    <th className="px-4 py-2 font-medium">Changes from the draft before</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {[...snapshots].reverse().map((s, i) => {
                    const n = changesInto(s);
                    const isFirst = s.id === snapshots[0].id;
                    return (
                      <tr key={s.id} className="align-top">
                        <td className="px-4 py-2.5 whitespace-nowrap">
                          <span className="num font-semibold">Draft {s.draft_no}</span>
                          {i === 0 ? (
                            <Pill tone="idle" className="ml-2">
                              Latest
                            </Pill>
                          ) : null}
                        </td>
                        <td className="px-3 py-2.5">
                          {s.label || <span className="text-muted-foreground">No label</span>}
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap">{s.created_by}</td>
                        <td className="num px-3 py-2.5 text-[13px] whitespace-nowrap">{formatTimestamp(s.created_at, tz)}</td>
                        <td className="num px-3 py-2.5 text-right">{linesOf(s).length.toLocaleString("en-US")}</td>
                        <td className="px-4 py-2.5 text-[13px]">
                          {isFirst ? (
                            <span className="text-muted-foreground">First draft, nothing to compare against</span>
                          ) : n === 0 ? (
                            <span className="text-muted-foreground">No lines changed</span>
                          ) : (
                            <a href={`#changes-${s.id}`} className="font-medium underline underline-offset-2">
                              {plural(n, "line")} changed
                            </a>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            </>
          )}
        </Section>

        {columns.length > 0 && snapshots.length > 0 ? (
          <Section
            title="Totals by category"
            description={`${entity.name}, ${periodLabel(period, { long: true })}. Pick any two drafts to see the change in each category.`}
          >
            <TotalsComparison
              key={`${entity.id}:${columns.map((c) => c.key).join(",")}`}
              columns={columns}
              defaultFrom={defaultFrom}
              defaultTo={defaultToKey}
              unclassified={UNCLASSIFIED}
            />
          </Section>
        ) : null}

        {snapshots.length > 0 ? (
          <Section
            title="Change log"
            description="Written automatically when a draft is saved: every line whose category or bucket differs from the draft before."
            bodyClassName="divide-y divide-border"
          >
            {pending.length > 0 && latest ? (
              <ChangeGroup
                heading={`Since Draft ${latest.draft_no}`}
                badge={<Pill tone="warn">Not saved yet</Pill>}
                note={`${plural(pending.length, "line")} changed since Draft ${latest.draft_no} was saved. This is a preview: save Draft ${nextNo} to write it to the change log.`}
                rows={pending}
                sources={sources}
              />
            ) : null}
            {logGroups.length === 0 && pending.length === 0 ? (
              <EmptyState
                icon={<History />}
                title="Nothing to compare yet"
                description="The change log starts with Draft 2. It lists each line that moved since Draft 1, with its old and new category and bucket."
              />
            ) : null}
            {logGroups.map(({ from, to, rows }) => (
              <ChangeGroup
                key={to.id}
                id={`changes-${to.id}`}
                heading={`Draft ${from.draft_no} to Draft ${to.draft_no}`}
                badge={to.label ? <span className="text-xs text-muted-foreground">{to.label}</span> : null}
                note={`${rows.length === 0 ? "No lines" : plural(rows.length, "line")} changed. Draft ${to.draft_no} saved by ${to.created_by}, ${formatTimestamp(to.created_at, tz)}.`}
                rows={rows}
                sources={sources}
              />
            ))}
          </Section>
        ) : null}
      </div>
    </>
  );
}

/** One consecutive pair of drafts and the lines that moved between them. */
function ChangeGroup({
  id,
  heading,
  badge,
  note,
  rows,
  sources,
}: {
  id?: string;
  heading: string;
  badge?: React.ReactNode;
  note: string;
  rows: Change[];
  sources: Map<string, LineSource>;
}) {
  return (
    <div id={id} className="scroll-mt-20">
      <div className="px-4 pt-3 pb-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="num text-[13px] font-semibold">{heading}</h3>
          {badge}
        </div>
        <p className="mt-0.5 text-xs text-muted-foreground">{note}</p>
      </div>

      {rows.length > 0 ? (
        <>
          {/* Wide screens: one row per line that moved. */}
          <div className="scroll-thin hidden overflow-x-auto md:block">
            <table className="w-full min-w-[860px] table-fixed text-sm">
              <colgroup>
                <col className="w-[124px]" />
                <col />
                <col className="w-[124px]" />
                <col className="w-[27%]" />
                <col className="w-[20%]" />
              </colgroup>
              <thead>
                <tr className="border-y border-border text-left text-xs font-medium text-muted-foreground">
                  <th className="px-4 py-2 font-medium">Date</th>
                  <th className="px-3 py-2 font-medium">Description and source</th>
                  <th className="px-3 py-2 text-right font-medium">Amount</th>
                  <th className="px-3 py-2 font-medium">Old category, new category</th>
                  <th className="px-4 py-2 font-medium">Old bucket, new bucket</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {rows.map((c) => (
                  <tr key={c.line_key} className="align-top">
                    <td className="num px-4 py-2.5 text-[13px] whitespace-nowrap">{formatDate(c.txn_date, { year: true })}</td>
                    <td className="px-3 py-2.5">
                      <div className="font-medium break-words">{c.description}</div>
                      <Source source={sources.get(c.line_key)} />
                    </td>
                    <td className="px-3 py-2.5 text-right whitespace-nowrap">
                      <Money cents={c.amount_cents} />
                    </td>
                    <td className="px-3 py-2.5">
                      <Moved from={c.old_category} to={c.new_category} />
                    </td>
                    <td className="px-4 py-2.5">
                      <Moved from={c.old_bucket} to={c.new_bucket} blank="No bucket" />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Phones: one card per line. */}
          <ul className="divide-y divide-border border-t border-border md:hidden">
            {rows.map((c) => (
              <li key={c.line_key} className="space-y-2 px-4 py-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-sm font-medium break-words">{c.description}</div>
                    <div className="num mt-0.5 text-xs text-muted-foreground">{formatDate(c.txn_date, { year: true })}</div>
                  </div>
                  <Money cents={c.amount_cents} className="shrink-0 text-sm" />
                </div>
                <Source source={sources.get(c.line_key)} />
                <div>
                  <div className="text-[11px] font-medium text-muted-foreground">Category</div>
                  <Moved from={c.old_category} to={c.new_category} />
                </div>
                <div>
                  <div className="text-[11px] font-medium text-muted-foreground">Bucket</div>
                  <Moved from={c.old_bucket} to={c.new_bucket} blank="No bucket" />
                </div>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}

/** Where the line comes from: the statement line, and the QBO row it is matched to today. */
function Source({ source }: { source: LineSource | undefined }) {
  if (!source) {
    return <div className="mt-0.5 text-xs text-muted-foreground">Statement line is no longer on file for this month</div>;
  }
  return (
    <div className="mt-0.5 text-xs text-muted-foreground">
      {source.account_name} <Mask last4={source.account_mask} className="text-xs" />,{" "}
      <span className="num">line {source.line_no}</span>,{" "}
      {source.qbo_row_ref ? (
        <span className="num" title="The QBO row this statement line is matched to today">
          QBO row {source.qbo_row_ref}
        </span>
      ) : (
        "no QBO row matched"
      )}
    </div>
  );
}

/** Old value, arrow, new value. Placeholders written by the diff (added or removed lines) are shown muted. */
function Moved({ from, to, blank }: { from: string; to: string; blank?: string }) {
  const show = (value: string, strong: boolean) => {
    const placeholder = value === "" || value.startsWith("(");
    const text = value === "" ? (blank ?? "None") : value;
    if (value === UNCLASSIFIED) return <Pill tone="warn">{text}</Pill>;
    return (
      <span className={cn(placeholder ? "text-muted-foreground" : strong ? "font-medium" : "text-muted-foreground")}>{text}</span>
    );
  };
  if (from === to) {
    return (
      <div className="text-[13px] leading-snug">
        {show(to, false)} <span className="text-[11px] text-muted-foreground">(unchanged)</span>
      </div>
    );
  }
  return (
    <div className="text-[13px] leading-snug">
      <div>{show(from, false)}</div>
      <div className="mt-0.5 flex items-start gap-1.5">
        <ArrowRight className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-label="to" />
        {show(to, true)}
      </div>
    </div>
  );
}
