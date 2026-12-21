"use client";

import {
  columnFilteringFeature,
  createColumnHelper,
  createFilteredRowModel,
  createPaginatedRowModel,
  createSortedRowModel,
  globalFilteringFeature,
  metaHelper,
  rowExpandingFeature,
  rowPaginationFeature,
  rowSortingFeature,
  sortFn_basic,
  tableFeatures,
  useTable,
  type FilterFn,
} from "@tanstack/react-table";
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Download, Search, X } from "lucide-react";
import Papa from "papaparse";
import { Fragment, useMemo, useState } from "react";

import { EmptyState } from "@/components/app/page-header";
import { Pill } from "@/components/app/pill";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { noEmDash } from "@/lib/format";
import { cn } from "@/lib/utils";

/** One audit entry, already formatted and scoped on the server. Identifiers arrive masked. */
export interface AuditRow {
  id: string;
  /** Milliseconds since the epoch, for sorting. */
  ts: number;
  /** Timestamp in the practice timezone, as shown. */
  time: string;
  /** Raw timestamp as stored (UTC). */
  iso: string;
  actor: string;
  action: string;
  /** The part of the action before the dot: document, tieout, hold, rule, batch... */
  family: string;
  summary: string;
  /** Client name, or empty for practice-wide entries. */
  client: string;
  /** Entity short name, or empty. */
  entity: string;
  subjectType: string;
  subjectId: string | null;
  /** Pretty-printed detail JSON, or null when nothing extra was recorded. */
  detail: string | null;
}

type Indexed = AuditRow & { haystack: string };

const PAGE_SIZE = 50;
const ALL = "__all__";

const features = tableFeatures({
  columnFilteringFeature,
  globalFilteringFeature,
  rowSortingFeature,
  rowPaginationFeature,
  rowExpandingFeature,
  filteredRowModel: createFilteredRowModel(),
  sortedRowModel: createSortedRowModel(),
  paginatedRowModel: createPaginatedRowModel(),
  sortFns: { basic: sortFn_basic },
  columnMeta: metaHelper<{ className?: string }>(),
});

/** Text search over who, action, what, client, entity and the detail JSON. The query arrives lowercased. */
const searchFilter: FilterFn<typeof features, Indexed> = (row, _columnId, query: string) =>
  row.original.haystack.includes(query);

/** Action family filter: the part of the action before the dot. */
const familyFilter: FilterFn<typeof features, Indexed> = (row, _columnId, family: string) =>
  row.original.family === family;

const helper = createColumnHelper<typeof features, Indexed>();

const columns = helper.columns([
  helper.accessor("ts", {
    id: "time",
    header: "Time",
    cell: ({ row }) => <span className="num text-xs whitespace-nowrap">{row.original.time}</span>,
    sortFn: "basic",
    sortDescFirst: true,
    enableGlobalFilter: false,
    enableColumnFilter: false,
    meta: { className: "w-[196px]" },
  }),
  helper.accessor("actor", {
    header: "Who",
    cell: ({ getValue }) => <span className="text-[13px]">{getValue()}</span>,
    enableSorting: false,
    enableGlobalFilter: false,
    enableColumnFilter: false,
    meta: { className: "w-[132px]" },
  }),
  helper.accessor("action", {
    header: "Action",
    cell: ({ getValue }) => <ActionPill action={getValue()} />,
    filterFn: familyFilter,
    enableSorting: false,
    enableGlobalFilter: false,
    meta: { className: "w-[176px]" },
  }),
  helper.accessor("summary", {
    header: "What",
    cell: ({ getValue }) => <span className="text-[13px] leading-snug">{getValue()}</span>,
    enableSorting: false,
    enableColumnFilter: false,
  }),
  helper.accessor((row) => row.entity || row.client, {
    id: "scope",
    header: "Client or entity",
    cell: ({ row }) => <ScopeCell row={row.original} />,
    enableSorting: false,
    enableGlobalFilter: false,
    enableColumnFilter: false,
    meta: { className: "w-[168px]" },
  }),
]);

function ActionPill({ action }: { action: string }) {
  return (
    <Pill tone="idle" className="num font-medium">
      {action}
    </Pill>
  );
}

function ScopeCell({ row }: { row: AuditRow }) {
  if (row.entity) {
    return (
      <span className="text-[13px]">
        {row.entity}
        {row.client ? <span className="block text-[11px] text-muted-foreground">{row.client}</span> : null}
      </span>
    );
  }
  if (row.client) return <span className="text-[13px]">{row.client}</span>;
  return <span className="text-[13px] text-muted-foreground">Practice-wide</span>;
}

function DetailPanel({ row }: { row: AuditRow }) {
  return (
    <div className="grid gap-3 text-xs sm:grid-cols-[minmax(0,260px)_minmax(0,1fr)]">
      <dl className="space-y-2">
        <div>
          <dt className="font-medium text-muted-foreground">Recorded (UTC)</dt>
          <dd className="mt-0.5 font-mono break-all">{row.iso}</dd>
        </div>
        <div>
          <dt className="font-medium text-muted-foreground">Subject</dt>
          <dd className="mt-0.5 font-mono break-all">
            {row.subjectType}
            {row.subjectId ? <span className="block text-muted-foreground">{row.subjectId}</span> : null}
          </dd>
        </div>
        <div>
          <dt className="font-medium text-muted-foreground">Entry id</dt>
          <dd className="mt-0.5 font-mono break-all text-muted-foreground">{row.id}</dd>
        </div>
      </dl>
      <div className="min-w-0">
        <div className="font-medium text-muted-foreground">Detail</div>
        {row.detail ? (
          <pre className="scroll-thin mt-1 max-h-72 overflow-auto rounded-lg border border-border bg-card p-3 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap">
            {row.detail}
          </pre>
        ) : (
          <p className="mt-1 text-muted-foreground">No extra detail was recorded for this entry.</p>
        )}
      </div>
    </div>
  );
}

/** Cells that start with a formula character are neutralized, so a spreadsheet never runs log text as a formula. */
function buildCsv(rows: AuditRow[], timeHeader: string): string {
  const clean = (s: string | null) => noEmDash(s ?? "").replace(/\s*\n\s*/g, " ");
  return Papa.unparse(
    {
      fields: [timeHeader, "Timestamp (UTC)", "Who", "Action", "What", "Client", "Entity", "Subject type", "Subject id", "Detail"],
      data: rows.map((r) => [
        clean(r.time),
        r.iso,
        clean(r.actor),
        r.action,
        clean(r.summary),
        clean(r.client),
        clean(r.entity),
        r.subjectType,
        r.subjectId ?? "",
        clean(r.detail),
      ]),
    },
    { escapeFormulae: true },
  );
}

function download(name: string, text: string) {
  // The byte order mark makes Excel read the file as UTF-8.
  const blob = new Blob(["\uFEFF", text], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function AuditTable({
  rows,
  timezone,
  fileStem,
}: {
  rows: AuditRow[];
  /** IANA name of the practice timezone, used in the CSV header. */
  timezone: string;
  /** File name without extension, for example "audit-log_MV_2026-12-21". */
  fileStem: string;
}) {
  const data = useMemo<Indexed[]>(
    () =>
      rows.map((r) => ({
        ...r,
        haystack: [r.actor, r.action, r.summary, r.client, r.entity, r.subjectType, r.detail ?? "", r.time].join("\n").toLowerCase(),
      })),
    [rows],
  );
  const families = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of rows) counts.set(r.family, (counts.get(r.family) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [rows]);

  const [query, setQuery] = useState("");
  const [family, setFamily] = useState(ALL);

  const table = useTable({
    features,
    columns,
    data,
    getRowId: (row) => row.id,
    getRowCanExpand: () => true,
    globalFilterFn: searchFilter,
    enableSortingRemoval: false,
    initialState: {
      sorting: [{ id: "time", desc: true }],
      pagination: { pageIndex: 0, pageSize: PAGE_SIZE },
    },
  });

  const onSearch = (value: string) => {
    setQuery(value);
    table.setGlobalFilter(value.trim().toLowerCase());
  };
  const onFamily = (value: string) => {
    setFamily(value);
    table.setColumnFilters(value === ALL ? [] : [{ id: "action", value }]);
  };

  const filtered = table.getPrePaginatedRowModel().rows;
  const pageRows = table.getRowModel().rows;
  const { pageIndex } = table.state.pagination;
  const pageCount = Math.max(table.getPageCount(), 1);
  const first = filtered.length === 0 ? 0 : pageIndex * PAGE_SIZE + 1;
  const last = Math.min((pageIndex + 1) * PAGE_SIZE, filtered.length);
  const isFiltered = query.trim() !== "" || family !== ALL;
  const columnCount = columns.length + 1;

  return (
    <div>
      <div className="flex flex-col gap-2 border-b border-border px-4 py-3 md:flex-row md:items-center">
        <div className="relative md:w-72">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            value={query}
            onChange={(e) => onSearch(e.target.value)}
            placeholder="Search who, what, action, detail"
            aria-label="Search the audit log"
            className="bg-card pl-8"
          />
        </div>
        <Select value={family} onValueChange={onFamily}>
          <SelectTrigger className="w-full bg-card md:w-52" aria-label="Filter by action family">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All actions ({rows.length.toLocaleString("en-US")})</SelectItem>
            {families.map(([name, count]) => (
              <SelectItem key={name} value={name}>
                <span className="num text-[13px]">{name}</span>
                <span className="text-muted-foreground">({count.toLocaleString("en-US")})</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {isFiltered ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              onSearch("");
              onFamily(ALL);
            }}
          >
            <X />
            Clear
          </Button>
        ) : null}
        <div className="flex items-center justify-between gap-3 md:ml-auto">
          <span className="text-xs text-muted-foreground" aria-live="polite">
            {isFiltered
              ? `${filtered.length.toLocaleString("en-US")} of ${rows.length.toLocaleString("en-US")} entries`
              : `${rows.length.toLocaleString("en-US")} ${rows.length === 1 ? "entry" : "entries"}`}
          </span>
          <Button
            type="button"
            variant="outline"
            className="bg-card"
            disabled={filtered.length === 0}
            onClick={() =>
              download(
                `${fileStem}.csv`,
                buildCsv(
                  filtered.map((r) => r.original),
                  `Time (${timezone})`,
                ),
              )
            }
          >
            <Download />
            Download CSV
          </Button>
        </div>
      </div>

      {filtered.length === 0 ? (
        <EmptyState
          icon={<Search />}
          title={rows.length === 0 ? "Nothing has been logged yet" : "No entries match"}
          description={
            rows.length === 0
              ? "Uploads, tie-outs, approvals, rule edits and client emails appear here as they happen."
              : "Try a different search or action family."
          }
        />
      ) : (
        <>
          {/* Wide screens: the table. */}
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full min-w-[920px] table-fixed text-sm">
              <thead>
                {table.getHeaderGroups().map((group) => (
                  <tr key={group.id} className="border-b border-border text-left text-xs text-muted-foreground">
                    <th className="w-10 py-2 pl-4">
                      <span className="sr-only">Show detail</span>
                    </th>
                    {group.headers.map((header) => {
                      const sorted = header.column.getIsSorted();
                      return (
                        <th
                          key={header.id}
                          className={cn("px-3 py-2 font-medium", header.column.columnDef.meta?.className)}
                          aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : undefined}
                        >
                          {header.column.getCanSort() ? (
                            <button
                              type="button"
                              onClick={header.column.getToggleSortingHandler()}
                              className="-mx-1.5 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-medium text-foreground hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                              title={sorted === "desc" ? "Newest first. Click for oldest first." : "Oldest first. Click for newest first."}
                            >
                              <table.FlexRender header={header} />
                              {sorted === "asc" ? <ArrowUp className="size-3.5" /> : <ArrowDown className="size-3.5" />}
                            </button>
                          ) : (
                            <table.FlexRender header={header} />
                          )}
                        </th>
                      );
                    })}
                  </tr>
                ))}
              </thead>
              <tbody className="divide-y divide-border">
                {pageRows.map((row) => {
                  const open = row.getIsExpanded();
                  return (
                    <Fragment key={row.id}>
                      <tr
                        className={cn("cursor-pointer align-top transition-colors hover:bg-accent/50", open && "bg-accent/40")}
                        onClick={row.getToggleExpandedHandler()}
                      >
                        <td className="py-2.5 pl-4">
                          <button
                            type="button"
                            aria-expanded={open}
                            aria-label={open ? "Hide detail" : "Show detail"}
                            onClick={(e) => {
                              e.stopPropagation();
                              row.toggleExpanded();
                            }}
                            className="flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                          >
                            <ChevronRight className={cn("size-4 transition-transform", open && "rotate-90")} />
                          </button>
                        </td>
                        {row.getAllCells().map((cell) => (
                          <td key={cell.id} className="px-3 py-2.5">
                            <table.FlexRender cell={cell} />
                          </td>
                        ))}
                      </tr>
                      {open ? (
                        <tr className="bg-muted/40">
                          <td colSpan={columnCount} className="px-4 py-3 pl-14">
                            <DetailPanel row={row.original} />
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Phones: one stacked entry per row. */}
          <ul className="divide-y divide-border md:hidden">
            {pageRows.map((row) => {
              const r = row.original;
              const open = row.getIsExpanded();
              return (
                <li key={row.id}>
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={row.getToggleExpandedHandler()}
                    className={cn("block w-full px-4 py-3 text-left", open && "bg-accent/40")}
                  >
                    <span className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                      <ActionPill action={r.action} />
                      <span className="num text-[11px] text-muted-foreground">{r.time}</span>
                    </span>
                    <span className="mt-1.5 block text-[13px] leading-snug">{r.summary}</span>
                    <span className="mt-1 flex items-center gap-1 text-[11px] text-muted-foreground">
                      <ChevronRight className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
                      {r.actor}, {r.entity || r.client || "Practice-wide"}
                    </span>
                  </button>
                  {open ? (
                    <div className="bg-muted/40 px-4 py-3">
                      <DetailPanel row={r} />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-2.5">
            <span className="num text-xs text-muted-foreground">
              {first.toLocaleString("en-US")} to {last.toLocaleString("en-US")} of {filtered.length.toLocaleString("en-US")}
            </span>
            <div className="flex items-center gap-2">
              <span className="num text-xs text-muted-foreground">
                Page {pageIndex + 1} of {pageCount}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="bg-card"
                disabled={!table.getCanPreviousPage()}
                onClick={() => table.previousPage()}
              >
                <ChevronLeft />
                Previous
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="bg-card"
                disabled={!table.getCanNextPage()}
                onClick={() => table.nextPage()}
              >
                Next
                <ChevronRight />
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
