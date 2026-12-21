import { Money } from "@/components/app/money";
import type { PackageSections } from "@/lib/db/types";
import {
  balanceSheetRows,
  combinedBalanceSheetRows,
  combinedPnlRows,
  longDate,
  monthEndLabel,
  pnlRows,
  projectPnlRows,
  type CombinedPrintRow,
  type CombinedView,
  type StatementRow,
  workingCapitalRows,
} from "@/lib/engine/reports";
import { addMonths, formatMoney, formatUsd, periodLabel, plural } from "@/lib/format";
import type { PackageData } from "@/lib/services/packages";
import { cn } from "@/lib/utils";

/**
 * The package as the client will read it, in HTML. It renders the same row
 * lists as the PDF (`pnlRows`, `balanceSheetRows` and the rest), so the two
 * cannot show different figures. Lines marked "Builder note" are for the CPA
 * and are not printed.
 */

type Cell = number | string | null;

interface Row {
  kind: StatementRow["kind"];
  label: string;
  cells: Cell[];
}

const ROW: Record<Row["kind"], string> = {
  section: "",
  account: "",
  subtotal: "border-t border-border font-medium",
  total: "border-t border-foreground/30 bg-muted/60 font-semibold",
  grand_total: "border-t border-foreground/70 font-semibold",
};

function FigureTable({ columns, rows, minWidth = 420, testId }: { columns: string[]; rows: Row[]; minWidth?: number; testId?: string }) {
  // A table with many columns (the Combined View) is set tighter so it fits the card on a desktop. Narrower screens scroll it sideways.
  const dense = columns.length > 4;
  const pad = dense ? "px-2" : "px-3";
  return (
    <div className="overflow-x-auto">
      <table className={cn("w-full border-collapse", dense ? "text-xs" : "text-[13px]")} style={{ minWidth }} data-table={testId}>
        <thead>
          <tr className="border-b border-border">
            <th className="py-1.5 pr-3 text-left font-normal" />
            {columns.map((c, i) => (
              <th key={i} className={cn(pad, "py-1.5 text-right text-[11px] font-medium whitespace-nowrap text-muted-foreground last:pr-1")}>
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) =>
            r.kind === "section" ? (
              <tr key={i}>
                <td colSpan={columns.length + 1} className="pt-4 pb-1 font-semibold">
                  {r.label}
                </td>
              </tr>
            ) : (
              <tr key={i} className={ROW[r.kind]} data-row={r.kind}>
                <td className={cn("py-1", dense ? "pr-2" : "pr-3", r.kind === "account" ? (dense ? "pl-3" : "pl-4") : "pl-1", r.kind !== "account" && "py-1.5")}>
                  {r.label}
                </td>
                {r.cells.map((v, j) => (
                  <td key={j} className={cn("num py-1 text-right whitespace-nowrap last:pr-1", pad, r.kind !== "account" && "py-1.5")}>
                    {typeof v === "string" ? (
                      <span className="text-muted-foreground">{v}</span>
                    ) : v === null ? (
                      ""
                    ) : r.kind === "total" || r.kind === "grand_total" ? (
                      formatUsd(v)
                    ) : (
                      formatMoney(v)
                    )}
                  </td>
                ))}
              </tr>
            ),
          )}
        </tbody>
      </table>
    </div>
  );
}

function Block({ title, meta, id, children }: { title: string; meta?: string; id: string; children: React.ReactNode }) {
  return (
    <section className="mt-8 first:mt-0" data-section={id}>
      <header className="flex flex-wrap items-end justify-between gap-x-4 border-b border-foreground/70 pb-1.5">
        <h3 className="text-[15px] font-semibold">{title}</h3>
        {meta ? <span className="text-xs text-muted-foreground">{meta}</span> : null}
      </header>
      <div className="mt-2">{children}</div>
    </section>
  );
}

function Missing({ children }: { children: React.ReactNode }) {
  return (
    <p className="rounded-md border border-bad-line bg-bad-soft px-3 py-2 text-[13px] text-bad" data-missing>
      {children}
    </p>
  );
}

function Source({ names, what }: { names: string[]; what: string }) {
  return (
    <p className="mt-2 text-[11px] text-muted-foreground">
      Source: {names.length > 0 ? names.join(", ") : `${what} lines on file (no uploaded document is linked to them)`}
    </p>
  );
}

function BuilderNote({ tone = "warn", children }: { tone?: "warn" | "bad"; children: React.ReactNode }) {
  return (
    <p
      className={cn(
        "mt-2 rounded-md border px-3 py-2 text-xs",
        tone === "bad" ? "border-bad-line bg-bad-soft text-bad" : "border-warn-line bg-warn-soft text-warn",
      )}
    >
      <span className="font-semibold">Builder note, not printed: </span>
      {children}
    </p>
  );
}

function BalanceCheck({ difference }: { difference: number }) {
  const ok = difference === 0;
  return (
    <div
      className={cn(
        "mt-3 flex flex-wrap items-center justify-between gap-3 rounded-md border px-3 py-2 text-[13px]",
        ok ? "border-ok-line bg-ok-soft" : "border-bad-line bg-bad-soft",
      )}
      data-balance-check={ok ? "balanced" : "out"}
    >
      <span className={ok ? "text-ok" : "text-bad"}>
        {ok
          ? "Balance check: total assets less total liabilities and equity"
          : "Out of balance: total assets less total liabilities and equity. The difference is shown as it is, and nothing has been added to close it."}
      </span>
      <Money cents={difference} symbol variance className="font-semibold" />
    </div>
  );
}

const combinedCells = (r: CombinedPrintRow, ytd: boolean): Cell[] =>
  r.amounts === null
    ? []
    : [...r.amounts.by_entity, r.amounts.eliminations_cents, r.amounts.combined_cents, ...(ytd ? [r.amounts.combined_ytd_cents ?? "n/a"] : [])];

function CombinedNotes({ combined, missing }: { combined: CombinedView; missing: string[] }) {
  return (
    <div className="mt-2 grid gap-1 text-[11px] text-muted-foreground">
      <p>
        Each entity keeps its own column. The Eliminations column removes only the lines marked intercompany, and Combined is the sum of the
        entity columns and the eliminations.
      </p>
      {missing.length > 0 ? <p className="text-bad">No report was uploaded for: {missing.join(", ")}. That column is empty, not zero.</p> : null}
      {combined.excluded.length > 0 ? <p>Not part of this view: {combined.excluded.join(", ")}.</p> : null}
    </div>
  );
}

export function PackagePreview({ data, sections, bullets }: { data: PackageData; sections: PackageSections; bullets: string[] }) {
  const { period, pnl, balanceSheet: bs, projectPnl, cash, combinedView: combined } = data;
  const month = periodLabel(period, { long: true });
  const monthEnd = monthEndLabel(period);
  const shownBullets = bullets.map((b) => b.trim()).filter(Boolean);
  const names = combined?.entities.map((e) => e.short_name) ?? [];
  const cashHeaders = [periodLabel(period), periodLabel(addMonths(period, -1)), "Change"];
  const change = (now: number | null, prior: number | null): Cell => (now !== null && prior !== null ? now - prior : "n/a");
  const orNa = (v: number | null): Cell => v ?? "n/a";
  const projectColumns = [...projectPnl.projects, ...(projectPnl.projects.length > 1 ? ["Total"] : [])];

  return (
    <div className="px-5 py-6 sm:px-8 sm:py-8" data-preview>
      {/* Cover block */}
      <div data-section="cover">
        <div className="text-[11px] font-medium tracking-[0.18em] text-muted-foreground uppercase">{data.practiceName}</div>
        <div className="mt-2 border-t border-foreground/70 pt-4">
          <h2 className="text-2xl font-semibold tracking-tight text-balance">{data.title}</h2>
          <div className="mt-1 text-[15px]">{data.combined ? "Monthly financial package: Combined View" : "Monthly financial package"}</div>
          <div className="mt-1 text-xs text-muted-foreground">{month}</div>
          <div className="text-xs text-muted-foreground">
            Prepared {longDate(data.preparedOn)}
            {data.basis ? ` | ${data.basis === "cash" ? "Cash" : "Accrual"} basis` : ""}
          </div>
          {data.combined ? (
            <div className="mt-1 text-xs text-muted-foreground">
              Combined View of {data.entities.map((e) => e.name).join(", ")}. Intercompany balances are eliminated.
            </div>
          ) : null}
          {data.preliminary ? (
            <div className="mt-3 flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-md border border-foreground/70 px-3 py-2 text-xs" data-preliminary>
              <span className="font-semibold tracking-[0.14em]">PRELIMINARY</span>
              <span className="min-w-0 flex-1">
                {data.preliminaryNote ?? "These figures are preliminary and may change once every account is reconciled."}
              </span>
            </div>
          ) : null}
        </div>
      </div>

      <Block title="Executive commentary" id="commentary">
        {shownBullets.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">No commentary has been written for this package.</p>
        ) : (
          <ul className="grid list-disc gap-2 pl-5 text-sm leading-relaxed">
            {shownBullets.map((b, i) => (
              <li key={i}>{b}</li>
            ))}
          </ul>
        )}
      </Block>

      {sections.pnl ? (
        <Block
          title={combined ? "Combined Profit and Loss" : "Profit and Loss"}
          meta={combined ? `${month}, intercompany eliminated` : `${month} and year to date`}
          id="pnl"
        >
          {combined ? (
            !combined.pnl.has_data ? (
              <Missing>No Profit and Loss was uploaded for {month}.</Missing>
            ) : (
              <>
                <FigureTable
                  testId="combined-pnl"
                  minWidth={640}
                  columns={[...names, "Eliminations", "Combined", ...(combined.pnl.has_ytd ? ["Combined YTD"] : [])]}
                  rows={combinedPnlRows(combined).map((r) => ({
                    kind: r.kind,
                    label: r.is_intercompany ? `${r.label} (intercompany)` : r.label,
                    cells: combinedCells(r, combined.pnl.has_ytd),
                  }))}
                />
                <CombinedNotes combined={combined} missing={combined.missing_pnl} />
              </>
            )
          ) : !pnl.has_data ? (
            <Missing>No Profit and Loss was uploaded for {month}.</Missing>
          ) : (
            <>
              <FigureTable
                testId="pnl"
                columns={[periodLabel(period), "Year to date"]}
                rows={pnlRows(pnl).map((r) => ({
                  kind: r.kind,
                  label: r.label,
                  cells: r.kind === "section" ? [] : [r.month_cents, r.ytd_cents ?? "n/a"],
                }))}
              />
              {!pnl.has_ytd ? (
                <p className="mt-2 text-[11px] text-muted-foreground">n/a: the export for this month did not carry a year to date figure for that line.</p>
              ) : null}
            </>
          )}
          {data.sectionHasData.pnl ? <Source names={data.sources.pnl} what="Profit and Loss" /> : null}
          {pnl.unrecognized.length > 0 ? (
            <BuilderNote tone="bad">
              {plural(pnl.unrecognized.length, "line")} on the Profit and Loss {pnl.unrecognized.length === 1 ? "has" : "have"} a section the app does
              not recognize and {pnl.unrecognized.length === 1 ? "is" : "are"} in no total:{" "}
              {pnl.unrecognized.map((u) => `${u.name} (${u.section}, ${formatUsd(u.month_cents)})`).join("; ")}.
            </BuilderNote>
          ) : null}
        </Block>
      ) : null}

      {sections.balance_sheet ? (
        <Block
          title={combined ? "Combined Balance Sheet" : "Balance Sheet"}
          meta={combined ? `As of ${monthEnd}, intercompany eliminated` : `As of ${monthEnd}`}
          id="balance-sheet"
        >
          {combined ? (
            !combined.balance_sheet.has_data ? (
              <Missing>No Balance Sheet was uploaded for {month}.</Missing>
            ) : (
              <>
                <FigureTable
                  testId="combined-balance-sheet"
                  minWidth={700}
                  columns={[...names, "Eliminations", "Combined"]}
                  rows={[
                    ...combinedBalanceSheetRows(combined).map((r) => ({
                      kind: r.kind,
                      label: r.is_intercompany ? `${r.label} (intercompany)` : r.label,
                      cells: combinedCells(r, false),
                    })),
                    {
                      kind: "subtotal" as const,
                      label: "Assets less liabilities and equity",
                      cells: [
                        ...combined.balance_sheet.difference.by_entity,
                        combined.balance_sheet.difference.eliminations_cents,
                        combined.balance_sheet.difference.combined_cents,
                      ],
                    },
                  ]}
                />
                <BalanceCheck difference={combined.balance_sheet.difference.combined_cents} />
                {combined.balance_sheet.eliminations_difference_cents !== 0 ? (
                  <p className="mt-2 text-xs text-bad">
                    The intercompany balances do not offset: the eliminations leave{" "}
                    <span className="num">{formatUsd(combined.balance_sheet.eliminations_difference_cents)}</span>. Nothing has been added to close
                    that difference.
                  </p>
                ) : null}
                <CombinedNotes combined={combined} missing={combined.missing_balance_sheet} />
              </>
            )
          ) : !bs.has_data ? (
            <Missing>No Balance Sheet was uploaded for {month}.</Missing>
          ) : (
            <>
              <FigureTable
                testId="balance-sheet"
                columns={[monthEnd]}
                rows={balanceSheetRows(bs).map((r) => ({ kind: r.kind, label: r.label, cells: r.kind === "section" ? [] : [r.month_cents] }))}
              />
              <BalanceCheck difference={bs.difference_cents} />
            </>
          )}
          {data.sectionHasData.balance_sheet ? <Source names={data.sources.balance_sheet} what="Balance Sheet" /> : null}
          {bs.unrecognized.length > 0 ? (
            <BuilderNote tone="bad">
              {plural(bs.unrecognized.length, "line")} on the Balance Sheet {bs.unrecognized.length === 1 ? "has" : "have"} a section the app does
              not recognize and {bs.unrecognized.length === 1 ? "is" : "are"} in no total:{" "}
              {bs.unrecognized.map((u) => `${u.name} (${u.section}, ${formatUsd(u.cents)})`).join("; ")}.
            </BuilderNote>
          ) : null}
        </Block>
      ) : null}

      {sections.project_pnl ? (
        <Block title="Project and Tour Profit and Loss" meta={month} id="project-pnl">
          {!projectPnl.has_data ? (
            <Missing>No Profit and Loss line carries a project or tour tag for {month}.</Missing>
          ) : (
            <>
              <FigureTable
                testId="project-pnl"
                minWidth={320 + projectColumns.length * 110}
                columns={projectColumns}
                rows={projectPnlRows(projectPnl).map((r) => ({
                  kind: r.kind,
                  label: r.label,
                  cells: r.by_project === null ? [] : [...r.by_project, ...(projectPnl.projects.length > 1 ? [r.total_cents] : [])],
                }))}
              />
              {projectPnl.untagged.lines > 0 ? (
                <p className="mt-2 text-[11px] text-muted-foreground">
                  {plural(projectPnl.untagged.lines, "line")} on the Profit and Loss {projectPnl.untagged.lines === 1 ? "carries" : "carry"} no project
                  tag and {projectPnl.untagged.lines === 1 ? "is" : "are"} not part of this breakdown. Net of those lines:{" "}
                  <span className="num">{formatUsd(projectPnl.untagged.net_income_cents)}</span>.
                </p>
              ) : null}
              <Source names={data.sources.pnl} what="Profit and Loss" />
            </>
          )}
        </Block>
      ) : null}

      {sections.cash_summary ? (
        <Block title="Cash and Working Capital" meta={`As of ${monthEnd}`} id="cash">
          {!cash.has_data ? (
            <Missing>No Balance Sheet was uploaded for {month}, so there is no cash or working capital figure to report.</Missing>
          ) : (
            <>
              <h4 className="mt-3 text-[13px] font-semibold">Cash in bank</h4>
              {cash.cash_cents === null ? (
                <Missing>No bank account was identified on the balance sheet.</Missing>
              ) : (
                <FigureTable
                  testId="cash"
                  minWidth={520}
                  columns={cashHeaders}
                  rows={[
                    ...cash.cash_accounts.map((a) => ({
                      kind: "account" as const,
                      label: a.name,
                      cells: [a.cents, orNa(a.prior_cents), change(a.cents, a.prior_cents)],
                    })),
                    {
                      kind: "total" as const,
                      label: "Total cash",
                      cells: [cash.cash_cents, orNa(cash.prior_cash_cents), change(cash.cash_cents, cash.prior_cash_cents)],
                    },
                  ]}
                />
              )}
              <h4 className="mt-5 text-[13px] font-semibold">Working capital</h4>
              <FigureTable
                testId="working-capital"
                minWidth={520}
                columns={cashHeaders}
                rows={workingCapitalRows(cash).map((r) => ({
                  kind: r.kind,
                  label: r.label,
                  cells: [r.cents, orNa(r.prior_cents), change(r.cents, r.prior_cents)],
                }))}
              />
              <p className="mt-2 text-[11px] text-muted-foreground">Fixed assets, long term debt and equity are not part of working capital.</p>
              {cash.prior_only.length > 0 ? (
                <p className="mt-1 text-[11px] text-muted-foreground" data-prior-only>
                  In the {periodLabel(addMonths(period, -1))} totals but not on this month&apos;s balance sheet:{" "}
                  {cash.prior_only.map((l) => `${l.name} ${formatMoney(l.cents)}`).join(", ")}.
                </p>
              ) : null}
              {!cash.has_prior ? (
                <p className="mt-1 text-[11px] text-muted-foreground">n/a: no balance sheet is on file for the prior month end.</p>
              ) : null}
              <Source names={data.sources.balance_sheet} what="Balance Sheet" />
              {cash.classified_by_name.length > 0 ? (
                <BuilderNote>
                  The chart of accounts has no QBO account type for {cash.classified_by_name.join(", ")}, so {cash.classified_by_name.length === 1 ? "it was" : "they were"}{" "}
                  classified as current or non-current by account name. Check that this is right before sending.
                </BuilderNote>
              ) : null}
            </>
          )}
        </Block>
      ) : null}

      {sections.open_items ? (
        <Block title="Open Items" meta="Action needed" id="open-items">
          <div className="rounded-md border border-foreground/70 px-4 py-3 text-[13px]">
            {data.openItems.count === 0 ? (
              <>
                <div className="font-semibold">Nothing is waiting on you.</div>
                <div>There are no open questions for {month}.</div>
              </>
            ) : (
              <>
                <div className="font-semibold">
                  {plural(data.openItems.count, "open question")} {data.openItems.count === 1 ? "needs" : "need"} your answer
                  {data.openItems.total_cents !== 0 ? (
                    <>
                      , covering <span className="num">{formatUsd(data.openItems.total_cents)}</span> of transactions
                    </>
                  ) : null}
                  .
                </div>
                <div>
                  Each one is listed in the open items workbook. Until they are answered, the amounts involved stay unclassified and the figures in
                  this package may change.
                </div>
              </>
            )}
          </div>
          <p className="mt-2 text-[11px] text-muted-foreground">
            Source: client questions already sent and still open for {data.entities.map((e) => e.short_name).join(", ")}. The callout prints the
            count and the total only: no question text and no internal notes.
          </p>
          {data.draftedQuestions > 0 && data.pkg.status !== "sent" ? (
            <div data-drafted-questions={data.draftedQuestions}>
              <BuilderNote>
                {plural(data.draftedQuestions, "drafted question")} {data.draftedQuestions === 1 ? "is" : "are"} not included because{" "}
                {data.draftedQuestions === 1 ? "it has" : "they have"} not been sent. Send {data.draftedQuestions === 1 ? "it" : "them"} from Open
                Items first if the client should see {data.draftedQuestions === 1 ? "it" : "them"} counted here.
              </BuilderNote>
            </div>
          ) : null}
        </Block>
      ) : null}
    </div>
  );
}
