"use client";

import { ScanText, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo } from "react";

import { Money } from "@/components/app/money";
import { Pill, TONE, type Tone } from "@/components/app/pill";
import { formatDate, plural } from "@/lib/format";
import { cn } from "@/lib/utils";

import {
  HOLD_STATUS_LABEL,
  HOLD_STATUS_TONE,
  MISSING_AFTER_TITLE,
  MISSING_BEFORE_TITLE,
  matchLabel,
  rowMatchesFilter,
  type GridFilter,
  type GridLine,
  type GridRow,
  type GridTxn,
} from "../model";
import { LINES_ANCHOR, useTieoutWorkspace } from "../workspace-context";

const TABS: { key: Exclude<GridFilter, "cited">; label: string; tone?: Tone }[] = [
  { key: "all", label: "All" },
  { key: "matched", label: "Matched" },
  { key: "missing", label: "Missing from QBO", tone: "warn" },
  { key: "qbo_only", label: "In QBO only", tone: "warn" },
  { key: "mismatch", label: "Amount mismatch", tone: "bad" },
];

const ROW_GRID = "lg:grid-cols-[minmax(0,0.85fr)_8.75rem_minmax(0,1.15fr)]";
const STATEMENT_COLS = "lg:grid-cols-[2rem_3.25rem_minmax(0,1fr)_6.5rem]";
const QBO_COLS = "lg:grid-cols-[4.25rem_3.25rem_minmax(0,1fr)_6.5rem]";

interface Group {
  key: string;
  title: string | null;
  hint?: string;
  tone?: Tone;
  rows: GridRow[];
  /** Net of the group, shown in its heading. */
  subtotal?: { label: string; cents: number };
  emptyText?: string;
}

const lineTotal = (rows: GridRow[]) => rows.reduce((s, r) => s + (r.line?.amount_cents ?? 0), 0);
const txnTotal = (rows: GridRow[]) => rows.reduce((s, r) => s + (r.txn?.amount_cents ?? 0), 0);
const varianceTotal = (rows: GridRow[]) => rows.reduce((s, r) => s + r.variance_cents, 0);

function buildGroups(rows: GridRow[], filter: GridFilter, cutoff: string | null): Group[] {
  const of = (kind: GridRow["kind"]) => rows.filter((r) => r.kind === kind);
  const after: Group = {
    key: "missing_after",
    title: MISSING_AFTER_TITLE,
    hint: cutoff
      ? `Posted after ${cutoff}. The bank feed had not loaded these when the QBO export was taken.`
      : "No feed cutoff is set, so no line can be placed here. Set the cutoff below and run the tie-out again.",
    tone: "warn",
    rows: of("missing_after"),
    emptyText: "No statement line is waiting in For Review.",
  };
  const before: Group = {
    key: "missing_before",
    title: MISSING_BEFORE_TITLE,
    hint: cutoff
      ? `Posted on or before ${cutoff}, so the feed should already have brought these in. They need to be found or added.`
      : "No feed cutoff is set, so every missing line is treated as genuinely missing.",
    tone: "bad",
    rows: of("missing_before"),
    emptyText: "No statement line is genuinely missing.",
  };
  after.subtotal = { label: "Statement amount", cents: lineTotal(after.rows) };
  before.subtotal = { label: "Statement amount", cents: lineTotal(before.rows) };

  const qboOnly: Group = {
    key: "qbo_only",
    title: "In QBO, not on the statement",
    hint: "Outstanding items that have not cleared the bank, or entries with no bank activity behind them.",
    tone: "warn",
    rows: of("qbo_only"),
    emptyText: "Every QBO row is on the statement.",
  };
  qboOnly.subtotal = { label: "QBO amount", cents: txnTotal(qboOnly.rows) };

  const mismatch: Group = {
    key: "mismatch",
    title: "Paired, but the amounts differ",
    hint: "The same transaction on both sides with a different dollar amount. The variance is statement minus QBO.",
    tone: "bad",
    rows: of("mismatch"),
    emptyText: "No paired line has a different amount.",
  };
  mismatch.subtotal = { label: "Variance", cents: varianceTotal(mismatch.rows) };

  switch (filter) {
    case "missing":
      return [after, before];
    case "qbo_only":
      return [qboOnly];
    case "mismatch":
      return [mismatch];
    case "matched":
      return [{ key: "matched", title: null, rows: of("matched"), emptyText: "No statement line is matched to a QBO row yet." }];
    case "cited":
      return [after, before, qboOnly, mismatch].filter((g) => g.rows.length > 0);
    case "all": {
      const main = rows.filter((r) => rowMatchesFilter(r, "all"));
      const notCounted = of("not_counted");
      const groups: Group[] = [{ key: "all", title: null, rows: main, emptyText: "There are no statement lines or QBO rows on file for this month." }];
      if (notCounted.length > 0) {
        groups.push({
          key: "not_counted",
          title: "QBO rows left out of the tie-out",
          hint: "Voided rows count as zero in the register, and rows dated after the statement end belong to the next statement.",
          tone: "idle",
          rows: notCounted,
        });
      }
      return groups;
    }
  }
}

/**
 * Statement lines on the left, QBO register rows on the right, aligned row by
 * row through the stored matches. Every row carries its citation: the statement
 * line number or the QBO row reference.
 */
export function SideBySide({
  rows,
  accountId,
  period,
  cutoff,
  tieoutRun,
}: {
  rows: GridRow[];
  accountId: string;
  period: string;
  /** Feed cutoff, already formatted, or null when not set. */
  cutoff: string | null;
  tieoutRun: boolean;
}) {
  const { filter, setFilter, focus } = useTieoutWorkspace();

  const counts = useMemo(() => {
    const c: Record<GridFilter, number> = { all: 0, matched: 0, missing: 0, qbo_only: 0, mismatch: 0, cited: 0 };
    for (const r of rows) for (const f of Object.keys(c) as GridFilter[]) if (rowMatchesFilter(r, f)) c[f] += 1;
    return c;
  }, [rows]);

  // A citation can point at a grid row, a statement line or a QBO row.
  const rowKeyOf = useMemo(() => {
    const m = new Map<string, string>();
    for (const r of rows) {
      m.set(r.key, r.key);
      if (r.line) m.set(`line:${r.line.id}`, r.key);
      if (r.txn) m.set(`txn:${r.txn.id}`, r.key);
    }
    return m;
  }, [rows]);
  const focusedKey = focus ? (rowKeyOf.get(focus.key) ?? null) : null;

  useEffect(() => {
    if (!focus || !focusedKey) return;
    const frame = requestAnimationFrame(() => {
      document.getElementById(`row-${focusedKey}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return () => cancelAnimationFrame(frame);
  }, [focus, focusedKey]);

  const groups = buildGroups(rows, filter, cutoff);
  const statementLines = rows.filter((r) => r.line).length;
  const qboRows = rows.filter((r) => r.txn).length;
  const notCounted = rows.filter((r) => r.kind === "not_counted").length;

  return (
    <section id={LINES_ANCHOR} aria-label="Statement and QBO side by side" className="card-surface scroll-mt-20 overflow-hidden">
      <header className="border-b border-border px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold">Statement and QBO, side by side</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {plural(statementLines, "statement line")} and {plural(qboRows, "QBO row")}
              {notCounted > 0 ? ` (${notCounted} left out of the tie-out)` : ""}. Matched pairs share a row. Every row cites its line number or QBO row.
            </p>
          </div>
        </div>
        <div role="tablist" aria-label="Filter rows" className="mt-3 flex flex-wrap items-center gap-1.5">
          {TABS.map((t) => {
            const active = filter === t.key;
            const n = counts[t.key];
            return (
              <button
                key={t.key}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`tab-${t.key}`}
                onClick={() => setFilter(t.key)}
                className={cn(
                  "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none",
                  active ? "border-foreground bg-foreground text-background" : "border-border bg-background text-foreground hover:bg-muted",
                )}
              >
                {t.tone && n > 0 && !active ? <span aria-hidden className={cn("size-1.5 rounded-full", TONE[t.tone].dot)} /> : null}
                {t.label}
                <span className={cn("num", active ? "opacity-80" : "text-muted-foreground")}>{n}</span>
              </button>
            );
          })}
          {filter === "cited" ? (
            <span className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-foreground bg-foreground pr-1 pl-2.5 text-xs font-medium text-background">
              Cited items
              <span className="num opacity-80">{counts.cited}</span>
              <button
                type="button"
                aria-label="Show all rows"
                onClick={() => setFilter("all")}
                className="flex size-5 cursor-pointer items-center justify-center rounded hover:bg-background/20"
              >
                <X className="size-3" />
              </button>
            </span>
          ) : null}
        </div>
      </header>

      {!tieoutRun && rows.length > 0 ? (
        <div className="border-b border-border bg-idle-soft px-4 py-2 text-xs text-muted-foreground">
          The tie-out has not been run for this month, so nothing is paired yet. The rows below are what is on file.
        </div>
      ) : null}

      <div className={cn("hidden border-b border-border bg-muted/40 text-[11px] font-medium text-muted-foreground lg:grid", ROW_GRID)}>
        <div className={cn("grid items-center gap-x-2 px-4 py-2", STATEMENT_COLS)}>
          <span>Line</span>
          <span>Date</span>
          <span>Statement description</span>
          <span className="text-right">Amount</span>
        </div>
        <div className="flex items-center border-x border-border px-3 py-2">Match</div>
        <div className={cn("grid items-center gap-x-2 px-4 py-2", QBO_COLS)}>
          <span>QBO row</span>
          <span>Date</span>
          <span>Payee and memo</span>
          <span className="text-right">Amount</span>
        </div>
      </div>

      {groups.length === 0 ? <div className="px-4 py-8 text-center text-sm text-muted-foreground">No cited items. Nothing needs explaining.</div> : null}

      {groups.map((g) => (
        <div key={g.key} data-group={g.key}>
          {g.title ? (
            <div
              className={cn(
                "flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b px-4 py-2",
                g.tone ? cn(TONE[g.tone].soft, TONE[g.tone].line) : "border-border bg-muted/40",
              )}
            >
              <div className="min-w-0">
                <h3 className={cn("text-xs font-semibold", g.tone && g.tone !== "idle" ? TONE[g.tone].text : "")}>{g.title}</h3>
                {g.hint ? <p className="mt-0.5 text-[11px] text-foreground/70">{g.hint}</p> : null}
              </div>
              <div className="flex shrink-0 items-baseline gap-3 text-xs">
                <span className="num font-medium">{plural(g.rows.length, g.key === "qbo_only" || g.key === "not_counted" ? "row" : "line")}</span>
                {g.subtotal && g.rows.length > 0 ? (
                  <span className="text-muted-foreground">
                    {g.subtotal.label} <Money cents={g.subtotal.cents} className="font-semibold text-foreground" />
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}
          {g.rows.length === 0 ? (
            <div className="border-b border-border px-4 py-5 text-sm text-muted-foreground last:border-b-0">{g.emptyText}</div>
          ) : (
            <ul>
              {g.rows.map((row) => (
                <Row key={row.key} row={row} focused={row.key === focusedKey} holdsHref={`/holds?account=${accountId}&period=${period}`} />
              ))}
            </ul>
          )}
        </div>
      ))}
    </section>
  );
}

function Row({ row, focused, holdsHref }: { row: GridRow; focused: boolean; holdsHref: string }) {
  const m = matchLabel(row);
  const missing = row.kind === "missing_after" || row.kind === "missing_before";
  const showNote = row.note && (row.kind === "mismatch" || row.kind === "not_counted" || row.kind === "unpaired");
  return (
    <li
      id={`row-${row.key}`}
      data-kind={row.kind}
      className={cn(
        "grid scroll-mt-24 grid-cols-1 border-b border-border transition-colors last:border-b-0",
        ROW_GRID,
        focused ? "bg-ai-soft outline-2 -outline-offset-2 outline-ai" : "hover:bg-muted/30",
      )}
    >
      <div className="order-first flex flex-wrap items-center gap-x-2 gap-y-0.5 px-4 pt-2.5 lg:order-none lg:col-start-2 lg:row-start-1 lg:flex-col lg:items-start lg:justify-start lg:gap-1 lg:border-x lg:border-border lg:px-3 lg:py-2">
        <Pill tone={m.tone} title={row.note ?? undefined}>
          {m.label}
        </Pill>
        {m.detail ? <span className="num text-[11px] text-muted-foreground">{m.detail}</span> : null}
      </div>

      <div className="lg:col-start-1 lg:row-start-1">
        {row.line ? (
          <StatementCell line={row.line} missing={missing} holdsHref={holdsHref} />
        ) : (
          <EmptyCell>Not on the statement</EmptyCell>
        )}
      </div>

      <div className="lg:col-start-3 lg:row-start-1">{row.txn ? <QboCell txn={row.txn} /> : <EmptyCell>Not in QBO</EmptyCell>}</div>

      {showNote ? <div className="px-4 pb-2.5 text-xs text-muted-foreground lg:col-span-3 lg:row-start-2 lg:pt-0">{row.note}</div> : null}
    </li>
  );
}

function EmptyCell({ children }: { children: React.ReactNode }) {
  return (
    <div className="hidden h-full items-center bg-[repeating-linear-gradient(135deg,transparent,transparent_6px,var(--muted)_6px,var(--muted)_7px)] px-4 py-2 text-xs text-muted-foreground lg:flex">
      <span className="rounded bg-card px-1.5 py-0.5">{children}</span>
    </div>
  );
}

function StatementCell({ line, missing, holdsHref }: { line: GridLine; missing: boolean; holdsHref: string }) {
  return (
    <div className={cn("grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-0.5 px-4 py-2 lg:gap-x-2", STATEMENT_COLS)}>
      <div className="flex items-baseline gap-2 text-xs text-muted-foreground lg:contents">
        <span className="font-medium text-foreground/70 lg:hidden">Statement</span>
        <span className="num lg:order-1" title={`Statement line ${line.line_no}`}>
          <span className="lg:hidden">line </span>
          {line.line_no}
        </span>
        <span className="num lg:order-2">{formatDate(line.date)}</span>
      </div>
      <Money cents={line.amount_cents} className="text-right text-[13px] lg:order-4" />
      <div className="col-span-2 min-w-0 text-[13px] leading-snug lg:order-3 lg:col-span-1">
        <div className="break-words">{line.description}</div>
        {line.ocr_flag ? (
          <div className="mt-1 inline-flex items-start gap-1 rounded border border-warn-line bg-warn-soft px-1.5 py-0.5 text-[11px] text-warn">
            <ScanText aria-hidden className="mt-px size-3 shrink-0" />
            <span>
              <span className="font-semibold">Check against the PDF.</span> <span className="text-foreground/80">{line.ocr_note}</span>
            </span>
          </div>
        ) : null}
        {missing ? (
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
            {line.hold ? (
              <Link
                href={`${holdsHref}&hold=${line.hold.id}`}
                className="inline-flex items-center gap-1.5 rounded-full focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                title="Open this hold"
              >
                <Pill tone={HOLD_STATUS_TONE[line.hold.status]}>Hold: {HOLD_STATUS_LABEL[line.hold.status]}</Pill>
                <span className="underline decoration-dotted underline-offset-2">Open hold</span>
              </Link>
            ) : (
              <span>No hold yet. Run the tie-out to create one.</span>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function QboCell({ txn }: { txn: GridTxn }) {
  return (
    <div className={cn("grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-0.5 px-4 py-2 lg:gap-x-2", QBO_COLS)}>
      <div className="flex items-baseline gap-2 text-xs text-muted-foreground lg:contents">
        <span className="font-medium text-foreground/70 lg:hidden">QBO</span>
        <span className="num lg:order-1" title={`QBO row ${txn.row_ref}`}>
          {txn.row_ref}
        </span>
        <span className="num lg:order-2">{formatDate(txn.date)}</span>
      </div>
      <Money cents={txn.amount_cents} className={cn("text-right text-[13px] lg:order-4", txn.is_voided && "text-muted-foreground line-through")} />
      <div className="col-span-2 min-w-0 text-[13px] leading-snug lg:order-3 lg:col-span-1">
        <div className={cn("break-words", txn.is_voided && "text-muted-foreground line-through")}>{txn.text}</div>
        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
          <span>{txn.meta}</span>
          {txn.is_voided ? <Pill tone="idle">Voided</Pill> : null}
          {txn.uncleared && !txn.is_voided ? <Pill tone="warn">Uncleared</Pill> : null}
        </div>
      </div>
    </div>
  );
}
