"use client";

import {
  ArrowRight,
  CalendarDays,
  ClipboardList,
  FileStack,
  FileText,
  Landmark,
  Pencil,
  Plus,
  Repeat2,
  Scale,
  StickyNote,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState, useTransition } from "react";
import { toast } from "sonner";

import { setScopeAction } from "@/app/(app)/actions";
import { EmptyState, Section } from "@/components/app/page-header";
import { Pill, type Tone } from "@/components/app/pill";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

import { MilestoneDialog, type ClientOption, type EntityOption, type MilestoneDialogState, type MilestoneRow } from "./milestone-dialog";
import { dayLabel, RECURRENCE_LABEL, type CalendarEntry, type EntryState } from "./model";

const KIND_ICON: Record<CalendarEntry["kind"], LucideIcon> = {
  statement_close: FileText,
  recon_due: Scale,
  package_due: FileStack,
  tax: Landmark,
  reporting: ClipboardList,
  custom: StickyNote,
};

const KIND_NAME: Record<CalendarEntry["kind"], string> = {
  statement_close: "Statement close",
  recon_due: "Reconciliation deadline",
  package_due: "Package date",
  tax: "Tax milestone",
  reporting: "Reporting milestone",
  custom: "Custom milestone",
};

const STATE_TONE: Record<EntryState, Tone> = {
  done: "ok",
  overdue: "bad",
  soon: "warn",
  waiting: "idle",
  scheduled: "idle",
  milestone: "idle",
};

const STATE_CHIP: Record<EntryState, string> = {
  done: "border-ok-line bg-ok-soft text-ok",
  overdue: "border-bad-line bg-bad-soft text-bad",
  soon: "border-warn-line bg-warn-soft text-warn",
  waiting: "border-idle-line bg-idle-soft text-idle",
  scheduled: "border-idle-line bg-idle-soft text-idle",
  // Milestones are not close work: a plain card with its own icon, no status color.
  milestone: "border-border bg-card text-foreground",
};

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MAX_CHIPS = 3;

export function CalendarView({
  month,
  monthLabel,
  today,
  weeks,
  entries,
  milestones,
  clients,
  entities,
  scope,
  showClientCode,
  aside,
}: {
  month: string;
  monthLabel: string;
  today: string;
  weeks: string[][];
  /** Everything in the grid's date range, including the padding days of the months on either side. */
  entries: CalendarEntry[];
  milestones: MilestoneRow[];
  clients: ClientOption[];
  entities: EntityOption[];
  scope: { clientId: string | null; period: string };
  showClientCode: boolean;
  aside: React.ReactNode;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [dialog, setDialog] = useState<MilestoneDialogState | null>(null);
  const [hideDone, setHideDone] = useState(false);

  const byDay = useMemo(() => {
    const map = new Map<string, CalendarEntry[]>();
    for (const e of entries) {
      const list = map.get(e.date);
      if (list) list.push(e);
      else map.set(e.date, [e]);
    }
    return map;
  }, [entries]);

  const inMonth = entries.filter((e) => e.date.slice(0, 7) === month);
  const doneCount = inMonth.filter((e) => e.state === "done").length;
  const listed = hideDone ? inMonth.filter((e) => e.state !== "done") : inMonth;
  const listDays = [...new Set(listed.map((e) => e.date))];

  /** Close dates go to where they are resolved, with their month put in scope. Milestones open their form. */
  const open = (entry: CalendarEntry) => {
    if (entry.eventId) {
      const milestone = milestones.find((m) => m.id === entry.eventId);
      if (milestone) setDialog({ mode: "edit", milestone });
      return;
    }
    const href = entry.href;
    if (!href) return;
    start(async () => {
      try {
        if (entry.period && entry.period !== scope.period) {
          await setScopeAction({ clientId: scope.clientId, period: entry.period });
        }
        router.push(href);
      } catch {
        toast.error("That item could not be opened. Try again.");
      }
    });
  };

  const defaultDate = today.slice(0, 7) === month ? today : `${month}-01`;

  return (
    <div className={cn("transition-opacity", pending && "opacity-60")} aria-busy={pending}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <ul className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground" aria-label="Legend">
          <LegendDot className="bg-ok" label="Done" />
          <LegendDot className="bg-warn" label="Due within 3 days" />
          <LegendDot className="bg-bad" label="Overdue" />
          <LegendDot className="bg-idle" label="Scheduled" />
          <li className="flex items-center gap-1.5">
            <Landmark className="size-3" /> Tax
          </li>
          <li className="flex items-center gap-1.5">
            <ClipboardList className="size-3" /> Reporting
          </li>
          <li className="flex items-center gap-1.5">
            <StickyNote className="size-3" /> Custom
          </li>
        </ul>
        <Button onClick={() => setDialog({ mode: "create", date: defaultDate })}>
          <Plus /> Add milestone
        </Button>
      </div>

      {/* Month grid: tablet and up. On a phone the list below is the calendar. */}
      <section className="card-surface hidden overflow-hidden md:block" aria-label={`${monthLabel} month grid`}>
        <div className="grid grid-cols-7 border-b border-border bg-muted/50">
          {WEEKDAYS.map((d) => (
            <div key={d} className="px-2 py-1.5 text-[11px] font-semibold text-muted-foreground">
              {d}
            </div>
          ))}
        </div>
        <div className="grid grid-cols-7">
          {weeks.flat().map((day, i) => {
            const items = byDay.get(day) ?? [];
            const outside = day.slice(0, 7) !== month;
            const isToday = day === today;
            const shown = items.slice(0, MAX_CHIPS);
            const more = items.length - shown.length;
            const lastRow = i >= (weeks.length - 1) * 7;
            return (
              <div
                key={day}
                className={cn(
                  "group/day min-h-27 min-w-0 border-border p-1.5",
                  i % 7 !== 6 && "border-r",
                  !lastRow && "border-b",
                  outside && "bg-muted/40",
                )}
              >
                <div className="flex items-center justify-between">
                  <span
                    className={cn(
                      "num flex size-6 items-center justify-center rounded-full text-xs",
                      isToday ? "bg-foreground font-semibold text-background" : outside ? "text-muted-foreground/60" : "text-muted-foreground",
                    )}
                    aria-label={isToday ? `${dayLabel(day)}, today` : dayLabel(day)}
                  >
                    {Number(day.slice(8, 10))}
                  </span>
                  <button
                    type="button"
                    onClick={() => setDialog({ mode: "create", date: day })}
                    aria-label={`Add a milestone on ${dayLabel(day)}`}
                    className="flex size-5 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity outline-none group-hover/day:opacity-100 hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:ring-3 focus-visible:ring-ring/50"
                  >
                    <Plus className="size-3.5" />
                  </button>
                </div>
                <ul className={cn("mt-1 space-y-1", outside && "opacity-60")}>
                  {shown.map((entry) => (
                    <li key={entry.id}>
                      <Chip entry={entry} onOpen={open} />
                    </li>
                  ))}
                </ul>
                {more > 0 ? (
                  <Link
                    href={outside ? `/calendar?month=${day.slice(0, 7)}#day-${day}` : `#day-${day}`}
                    className="mt-1 block rounded px-1.5 text-[11px] font-medium text-muted-foreground hover:text-foreground"
                  >
                    +{more} more
                  </Link>
                ) : null}
              </div>
            );
          })}
        </div>
      </section>

      <div className="grid gap-6 md:mt-6 xl:grid-cols-[minmax(0,1fr)_400px]">
        <Section
          title={`${monthLabel} in order`}
          description={
            inMonth.length === 0
              ? "Nothing falls in this month."
              : `${inMonth.length} ${inMonth.length === 1 ? "date" : "dates"}, ${doneCount} done. Each one opens where it gets resolved.`
          }
          actions={
            doneCount > 0 ? (
              <div className="flex items-center gap-2">
                <Switch id="hide-done" checked={hideDone} onCheckedChange={setHideDone} />
                <Label htmlFor="hide-done" className="text-xs font-normal text-muted-foreground">
                  Hide done
                </Label>
              </div>
            ) : null
          }
        >
          {listDays.length === 0 ? (
            <EmptyState
              icon={<CalendarDays />}
              title={inMonth.length === 0 ? "Nothing on the calendar this month" : "Everything this month is done"}
              description={
                inMonth.length === 0
                  ? "Statement closes, reconciliation deadlines, package dates and milestones show up here."
                  : "Turn off Hide done to see the finished items."
              }
            />
          ) : (
            <ol>
              {listDays.map((day) => (
                <li key={day} id={`day-${day}`} className="scroll-mt-20 border-b border-border last:border-b-0">
                  <div className="flex items-center gap-2 bg-muted/40 px-4 py-1.5">
                    <span className={cn("text-xs font-semibold", day === today ? "text-foreground" : "text-muted-foreground")}>{dayLabel(day)}</span>
                    {day === today ? <Pill tone="idle">Today</Pill> : null}
                  </div>
                  <ul className="divide-y divide-border">
                    {listed
                      .filter((e) => e.date === day)
                      .map((entry) => (
                        <li key={entry.id}>
                          <Row entry={entry} onOpen={open} showClientCode={showClientCode} />
                        </li>
                      ))}
                  </ul>
                </li>
              ))}
            </ol>
          )}
        </Section>
        <div className="min-w-0">{aside}</div>
      </div>

      <MilestoneDialog state={dialog} onClose={() => setDialog(null)} clients={clients} entities={entities} />
    </div>
  );
}

function LegendDot({ className, label }: { className: string; label: string }) {
  return (
    <li className="flex items-center gap-1.5">
      <span className={cn("size-2 rounded-full", className)} />
      {label}
    </li>
  );
}

function Chip({ entry, onOpen }: { entry: CalendarEntry; onOpen: (entry: CalendarEntry) => void }) {
  const Icon = KIND_ICON[entry.kind];
  return (
    <button
      type="button"
      onClick={() => onOpen(entry)}
      title={`${entry.title}${entry.stateLabel ? ` (${entry.stateLabel})` : ""}`}
      className={cn(
        "flex w-full min-w-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-left text-[11px] leading-4 font-medium transition-colors outline-none hover:border-current focus-visible:ring-3 focus-visible:ring-ring/50",
        STATE_CHIP[entry.state],
      )}
    >
      <Icon className="size-3 shrink-0" aria-label={KIND_NAME[entry.kind]} />
      <span className="truncate">{entry.short}</span>
    </button>
  );
}

function Row({
  entry,
  onOpen,
  showClientCode,
}: {
  entry: CalendarEntry;
  onOpen: (entry: CalendarEntry) => void;
  showClientCode: boolean;
}) {
  const Icon = KIND_ICON[entry.kind];
  const milestone = entry.eventId !== null;
  return (
    <button
      type="button"
      onClick={() => onOpen(entry)}
      className="group flex w-full items-start gap-3 px-4 py-2.5 text-left transition-colors outline-none hover:bg-accent/60 focus-visible:bg-accent/60"
    >
      <span
        className={cn(
          "mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md border",
          STATE_CHIP[entry.state],
        )}
        title={KIND_NAME[entry.kind]}
      >
        <Icon className="size-3.5" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-[13px] font-medium">{entry.title}</span>
          {entry.stateLabel ? <Pill tone={STATE_TONE[entry.state]}>{entry.stateLabel}</Pill> : null}
          {showClientCode && entry.clientCode ? <span className="num text-[11px] text-muted-foreground">{entry.clientCode}</span> : null}
        </span>
        {milestone ? (
          <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
            <span>{KIND_NAME[entry.kind]}</span>
            {entry.recurrence && entry.recurrence !== "none" ? (
              <span className="flex items-center gap-1">
                <Repeat2 className="size-3" />
                {RECURRENCE_LABEL[entry.recurrence]}
              </span>
            ) : null}
            {entry.notes ? <span className="min-w-0">{entry.notes}</span> : null}
          </span>
        ) : null}
      </span>
      <span className="mt-0.5 hidden shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground group-hover:text-foreground sm:flex">
        {milestone ? (
          <>
            Edit <Pencil className="size-3" />
          </>
        ) : (
          <>
            {entry.action} <ArrowRight className="size-3.5" />
          </>
        )}
      </span>
    </button>
  );
}
