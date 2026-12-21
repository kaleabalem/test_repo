"use client";

import { ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown } from "lucide-react";
import { useRouter } from "next/navigation";
import { Fragment, useEffect, useRef, useState, useTransition } from "react";
import { toast } from "sonner";

import { setScopeAction } from "@/app/(app)/actions";
import { Pill } from "@/components/app/pill";
import { StatusPill } from "@/components/app/status-pill";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

import type { AccountCell, ClientRow, MonthSummary, RollupCell } from "./model";

/** A faint wash over whatever the row color is, so the month in scope reads as one column. */
const SCOPE_COLUMN = "shadow-[inset_0_0_0_999px_color-mix(in_srgb,var(--foreground)_5%,transparent)]";

const CELL = "border-b border-border px-1 text-center align-middle";
const FIRST = "sticky left-0 z-10 w-40 max-w-40 min-w-40 border-r border-b border-border px-2 text-left sm:px-3 md:w-64 md:max-w-64 md:min-w-64";
const PILL = "pointer-events-none h-5 px-1.5 text-[10px]";

export function CloseMatrix({
  months,
  clients,
  scope,
}: {
  months: MonthSummary[];
  clients: ClientRow[];
  scope: { clientId: string | null; period: string };
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [closed, setClosed] = useState<Set<string>>(() => new Set());
  const scroller = useRef<HTMLDivElement>(null);
  const scopeHeader = useRef<HTMLTableCellElement>(null);

  // On a narrow screen, start with the month in scope in view instead of January.
  useEffect(() => {
    const box = scroller.current;
    const th = scopeHeader.current;
    if (!box || !th || box.scrollWidth <= box.clientWidth) return;
    const first = box.querySelector("th")?.getBoundingClientRect().width ?? 0;
    box.scrollLeft = Math.max(0, th.offsetLeft - first - (box.clientWidth - first - th.offsetWidth) / 2);
  }, []);

  /** Make a month the month in scope, then go to where that cell is worked on. */
  const go = (period: string, href: string | null) => {
    if (period === scope.period && !href) return;
    start(async () => {
      try {
        if (period !== scope.period) await setScopeAction({ clientId: scope.clientId, period });
        if (href) router.push(href);
      } catch {
        toast.error("The month in scope could not be changed. Try again.");
      }
    });
  };

  const toggle = (id: string) =>
    setClosed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const entityIds = clients.flatMap((c) => c.entities.map((e) => e.id));
  const anyOpen = entityIds.some((id) => !closed.has(id)) || clients.some((c) => !closed.has(c.id));
  const toggleAll = () => setClosed(anyOpen ? new Set(entityIds) : new Set());

  const scopeIndex = months.findIndex((m) => m.inScope);
  const column = (i: number) => (i === scopeIndex ? SCOPE_COLUMN : "");

  return (
    <div
      ref={scroller}
      aria-busy={pending}
      className={cn("scroll-thin relative max-h-[calc(100dvh-9rem)] min-h-40 overflow-auto transition-opacity", pending && "opacity-60")}
    >
      <table className="w-full border-separate border-spacing-0 text-[13px]">
        <thead>
          <tr>
            <th scope="col" className={cn(FIRST, "top-0 z-30 bg-card py-2 align-bottom font-medium")}>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold">Account</span>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      onClick={toggleAll}
                      aria-label={anyOpen ? "Collapse all accounts" : "Expand all accounts"}
                    >
                      {anyOpen ? <ChevronsDownUp /> : <ChevronsUpDown />}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{anyOpen ? "Collapse to entities" : "Expand all"}</TooltipContent>
                </Tooltip>
              </div>
              <div className="mt-1.5 text-[10px] font-normal text-muted-foreground">Reconciled accounts</div>
            </th>
            {months.map((m, i) => (
              <th
                key={m.period}
                ref={m.inScope ? scopeHeader : undefined}
                scope="col"
                className={cn("sticky top-0 z-20 min-w-18 border-b border-border bg-card px-1 py-2 text-center align-bottom", column(i))}
              >
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      onClick={() => go(m.period, null)}
                      aria-pressed={m.inScope}
                      aria-label={m.inScope ? `${m.label}, the month in scope` : `Set ${m.label} as the month in scope`}
                      className={cn(
                        "rounded-md px-2 py-0.5 text-xs font-semibold transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                        m.inScope ? "bg-foreground text-background" : "text-muted-foreground hover:bg-accent hover:text-foreground",
                      )}
                    >
                      {m.short}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>{m.inScope ? `${m.label} is the month in scope` : `Set ${m.label} as the month in scope`}</TooltipContent>
                </Tooltip>
                <Completion month={m} />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {clients.map((client) => {
            const clientOpen = !closed.has(client.id);
            return (
              <Fragment key={client.id}>
                <tr className="bg-[color-mix(in_srgb,var(--muted)_70%,var(--card))]">
                  <th scope="row" className={cn(FIRST, "h-10 bg-[color-mix(in_srgb,var(--muted)_70%,var(--card))] font-semibold")}>
                    <RowToggle open={clientOpen} onClick={() => toggle(client.id)} label={client.name}>
                      <span className="truncate">{client.name}</span>
                      <span className="num shrink-0 text-[10px] font-medium text-muted-foreground">{client.code}</span>
                    </RowToggle>
                  </th>
                  {client.cells.map((cell, i) => (
                    <RollupTd key={cell.period} cell={cell} onGo={go} className={column(i)} />
                  ))}
                </tr>

                {clientOpen
                  ? client.entities.map((entity) => {
                      const entityOpen = !closed.has(entity.id);
                      return (
                        <Fragment key={entity.id}>
                          <tr>
                            <th scope="row" className={cn(FIRST, "h-9 bg-card font-medium")} title={entity.legalName}>
                              <RowToggle open={entityOpen} onClick={() => toggle(entity.id)} label={entity.name} className="pl-3 md:pl-5">
                                <span className="truncate">{entity.name}</span>
                                <span className="num shrink-0 text-[10px] font-normal text-muted-foreground">{entity.accountCount}</span>
                              </RowToggle>
                            </th>
                            {entity.cells.map((cell, i) => (
                              <RollupTd key={cell.period} cell={cell} onGo={go} className={column(i)} />
                            ))}
                          </tr>
                          {entityOpen
                            ? entity.accounts.map((account) => (
                                <tr key={account.id} className="group/row">
                                  <th
                                    scope="row"
                                    className={cn(FIRST, "h-8.5 bg-card font-normal group-hover/row:bg-accent")}
                                    title={`${entity.name} ${account.name} ${account.mask}`}
                                  >
                                    <span className="flex items-center gap-1.5 pl-6 md:pl-10.5">
                                      <span className="truncate text-foreground/85">{account.name}</span>
                                      <span className="num shrink-0 text-[11px] text-muted-foreground">{account.mask}</span>
                                    </span>
                                  </th>
                                  {account.cells.map((cell, i) => (
                                    <AccountTd
                                      key={cell.period}
                                      cell={cell}
                                      name={`${entity.name} ${account.name} ${account.mask}`}
                                      month={months[i].label}
                                      onGo={go}
                                      className={cn("group-hover/row:bg-accent", column(i))}
                                    />
                                  ))}
                                </tr>
                              ))
                            : null}
                        </Fragment>
                      );
                    })
                  : null}

                {clientOpen
                  ? client.excluded.map((row) => (
                      <tr key={`x-${row.id}`} className="text-muted-foreground">
                        <th scope="row" className={cn(FIRST, "h-8.5 bg-card font-normal")} title={`${row.name}${row.mask ? ` ${row.mask}` : ""}`}>
                          <span className={cn("flex items-center gap-1.5 opacity-70", row.nested ? "pl-6 md:pl-10.5" : "pl-3 md:pl-5")}>
                            <span className="truncate">{row.name}</span>
                            {row.mask ? <span className="num shrink-0 text-[11px]">{row.mask}</span> : null}
                          </span>
                        </th>
                        <td colSpan={months.length} className="border-b border-border px-3 py-1.5 text-left text-xs">
                          {/* Sticks beside the first column, so the reason stays readable while the months scroll. */}
                          <span className="sticky left-43 flex w-fit max-w-[calc(100vw-13.5rem)] flex-col items-start gap-1 md:left-67 md:max-w-none md:flex-row md:items-center md:gap-2">
                            <Pill tone="idle" className="h-5 shrink-0 px-1.5 text-[10px] opacity-80">
                              {row.tag}
                            </Pill>
                            <span className="min-w-0">{row.reason}</span>
                          </span>
                        </td>
                      </tr>
                    ))
                  : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function RowToggle({
  open,
  onClick,
  label,
  className,
  children,
}: {
  open: boolean;
  onClick: () => void;
  label: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-expanded={open}
      aria-label={`${open ? "Collapse" : "Expand"} ${label}`}
      className={cn(
        "flex w-full min-w-0 items-center gap-1.5 rounded-sm text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
        className,
      )}
    >
      {open ? (
        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
      ) : (
        <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
      )}
      {children}
    </button>
  );
}

/** Share of included accounts reconciled that month: a thin bar and the count behind it. */
function Completion({ month }: { month: MonthSummary }) {
  if (month.total === 0) {
    return (
      <div className="mt-1.5" aria-hidden>
        <div className="mx-auto h-1 w-11" />
        <div className="num mt-1 text-[10px] leading-none">&nbsp;</div>
      </div>
    );
  }
  const pct = Math.round((month.reconciled / month.total) * 100);
  return (
    <div
      className="mt-1.5"
      role="img"
      aria-label={`${month.label}: ${month.reconciled} of ${month.total} accounts reconciled`}
      title={`${month.reconciled} of ${month.total} included accounts reconciled (${pct}%)`}
    >
      <div className="mx-auto h-1 w-11 overflow-hidden rounded-full bg-idle-line">
        <div className="h-full rounded-full bg-ok" style={{ width: `${pct}%` }} />
      </div>
      <div className={cn("num mt-1 text-[10px] leading-none font-normal", pct === 100 ? "text-ok" : "text-muted-foreground")}>
        {month.reconciled}/{month.total}
      </div>
    </div>
  );
}

function TipBody({ title, lines, hint }: { title: string; lines: string[]; hint?: string }) {
  return (
    <TooltipContent className="flex-col items-start gap-0.5 text-left">
      <span className="font-semibold">{title}</span>
      {lines.map((l) => (
        <span key={l}>{l}</span>
      ))}
      {hint ? <span className="opacity-70">{hint}</span> : null}
    </TooltipContent>
  );
}

const CELL_BUTTON =
  "relative inline-flex rounded-full outline-none transition-transform hover:scale-105 focus-visible:ring-3 focus-visible:ring-ring/60";

function AccountTd({
  cell,
  name,
  month,
  onGo,
  className,
}: {
  cell: AccountCell;
  name: string;
  month: string;
  onGo: (period: string, href: string | null) => void;
  className?: string;
}) {
  if (!cell.status) {
    return (
      <td className={cn(CELL, className)} title={cell.facts[0]} aria-label={`${name}, ${month}: ${cell.facts[0]}`} />
    );
  }
  const toTieout = cell.href?.startsWith("/tieout");
  return (
    <td className={cn(CELL, className)}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            onClick={() => onGo(cell.period, cell.href)}
            aria-label={`${name}, ${month}: ${cell.label}. ${cell.facts.join(" ")}`}
            className={CELL_BUTTON}
          >
            <StatusPill status={cell.status} short className={PILL} />
            {cell.flag ? <span className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-bad ring-2 ring-card" /> : null}
          </button>
        </TooltipTrigger>
        <TipBody
          title={cell.label}
          lines={cell.facts}
          hint={toTieout ? "Click to open the tie-out." : "Click to upload the statement."}
        />
      </Tooltip>
    </td>
  );
}

function RollupTd({
  cell,
  onGo,
  className,
}: {
  cell: RollupCell;
  onGo: (period: string, href: string | null) => void;
  className?: string;
}) {
  if (!cell.status) return <td className={cn(CELL, className)} />;
  return (
    <td className={cn(CELL, className)}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            onClick={() => onGo(cell.period, null)}
            aria-label={`${cell.facts[0]} ${cell.label}. ${cell.facts[1]}`}
            className={CELL_BUTTON}
          >
            <StatusPill status={cell.status} short className={PILL} />
          </button>
        </TooltipTrigger>
        <TipBody title={cell.label} lines={cell.facts} hint="Click to make this the month in scope." />
      </Tooltip>
    </td>
  );
}
