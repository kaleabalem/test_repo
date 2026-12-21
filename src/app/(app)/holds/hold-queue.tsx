"use client";

import { Inbox } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";

import { Money } from "@/components/app/money";
import { EmptyState } from "@/components/app/page-header";
import { Pill } from "@/components/app/pill";
import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import type { ID } from "@/lib/db/types";
import { formatUsd, maskAccount, periodLabel, plural } from "@/lib/format";
import { cn } from "@/lib/utils";

import { CheckRow, NativeSelect } from "../rules/form-bits";
import { approveLaneAction } from "./actions";
import { ClaudeImprove } from "./claude-improve";
import { HoldCard } from "./hold-card";
import { BulkApproveDialog, DismissDialog, RouteDialog, type BulkRequest, type RouteRequest } from "./hold-dialogs";
import {
  CONFIDENCE_FILTER_LABEL,
  CONFIDENCE_FILTERS,
  isGroupable,
  matchesConfidenceFilter,
  matchesStatusFilter,
  PENDING_STATUSES,
  STATUS_FILTER_LABEL,
  STATUS_FILTERS,
  type AccountView,
  type ConfidenceFilter,
  type EntityView,
  type HoldView,
  type StatusFilter,
} from "./hold-logic";
import { HoldPanel, type HoldPanelHandle } from "./hold-panel";

export interface QueueInitial {
  entity: ID | null;
  account: ID | null;
  status: StatusFilter;
  /** A hold to open on, from a link on another page. */
  hold?: ID | null;
}

interface Bucket {
  kind: "lane" | "group" | "single";
  key: string;
  holds: HoldView[];
}

interface EntitySection {
  entity: EntityView;
  holds: HoldView[];
  buckets: Bucket[];
  /** Gross dollars still pending for this entity in the current account scope. Money in and out are not netted. */
  held_cents: number;
}

const DESKTOP = "(min-width: 1024px)";

function useIsDesktop(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const mq = window.matchMedia(DESKTOP);
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    },
    () => window.matchMedia(DESKTOP).matches,
    () => true,
  );
}

const isPending = (h: HoldView) => PENDING_STATUSES.includes(h.status);
const grossCents = (holds: HoldView[]) => holds.reduce((s, h) => s + Math.abs(h.amount_cents), 0);

/** Totals for a group of lines. Money in and money out are shown apart, never netted. */
function GroupTotal({ holds }: { holds: HoldView[] }) {
  const inflow = holds.filter((h) => h.amount_cents > 0).reduce((s, h) => s + h.amount_cents, 0);
  const outflow = holds.filter((h) => h.amount_cents < 0).reduce((s, h) => s + h.amount_cents, 0);
  if (inflow !== 0 && outflow !== 0) {
    return (
      <span>
        in <Money cents={inflow} symbol />, out <Money cents={outflow} symbol />
      </span>
    );
  }
  return <Money cents={inflow + outflow} symbol />;
}

function Chip({
  label,
  value,
  tone,
  active,
  onClick,
}: {
  label: string;
  value: number;
  tone?: "warn" | "ok";
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      data-testid={`chip-${label.toLowerCase().replace(/\s+/g, "-")}`}
      className={cn(
        "card-surface px-3 py-2 text-left transition-colors outline-none hover:border-input focus-visible:ring-3 focus-visible:ring-ring/50",
        active && "border-foreground/40 ring-1 ring-foreground/20",
      )}
    >
      <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        {tone && value > 0 ? <span className={cn("size-1.5 rounded-full", tone === "warn" ? "bg-warn" : "bg-ok")} /> : null}
        {label}
      </div>
      <div className={cn("num mt-0.5 text-xl font-semibold", value > 0 && tone === "warn" && "text-warn", value > 0 && tone === "ok" && "text-ok")}>
        {value.toLocaleString("en-US")}
      </div>
    </button>
  );
}

export function HoldQueue({
  holds,
  entities,
  accounts,
  period,
  initial,
  llmReady,
}: {
  holds: HoldView[];
  entities: EntityView[];
  accounts: AccountView[];
  period: string;
  initial: QueueInitial;
  llmReady: boolean;
}) {
  const [entityFilter, setEntityFilter] = useState<string>(initial.entity ?? "all");
  const [accountFilter, setAccountFilter] = useState<string>(initial.account ?? "all");
  const [status, setStatus] = useState<StatusFilter>(initial.status);
  const [confidence, setConfidence] = useState<ConfidenceFilter>("all");
  const [grouped, setGrouped] = useState(true);
  const [selection, setSelection] = useState<{ id: ID; index: number } | null>(
    initial.hold ? { id: initial.hold, index: 0 } : null,
  );
  const [route, setRoute] = useState<RouteRequest | null>(null);
  const [dismiss, setDismiss] = useState<HoldView | null>(null);
  const [bulk, setBulk] = useState<BulkRequest | null>(null);
  const panelRef = useRef<HoldPanelHandle>(null);
  const isDesktop = useIsDesktop();
  const { pending, run } = useAction();

  const entityById = useMemo(() => new Map(entities.map((e) => [e.id, e])), [entities]);
  const accountById = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);

  const scoped = useMemo(
    () =>
      holds.filter(
        (h) => (entityFilter === "all" || h.entity_id === entityFilter) && (accountFilter === "all" || h.account_id === accountFilter),
      ),
    [holds, entityFilter, accountFilter],
  );
  const counts = useMemo(
    () => ({
      open: scoped.filter((h) => matchesStatusFilter(h.status, "open")).length,
      client: scoped.filter((h) => matchesStatusFilter(h.status, "client")).length,
      internal: scoped.filter((h) => matchesStatusFilter(h.status, "internal")).length,
      approved: scoped.filter((h) => matchesStatusFilter(h.status, "approved")).length,
      dismissed: scoped.filter((h) => matchesStatusFilter(h.status, "dismissed")).length,
    }),
    [scoped],
  );

  // One section per entity, in a fixed order. Lines of different entities never share a list or a total.
  const sections = useMemo<EntitySection[]>(() => {
    const out: EntitySection[] = [];
    for (const entity of entities) {
      const mine = scoped.filter((h) => h.entity_id === entity.id);
      const visible = mine.filter((h) => matchesStatusFilter(h.status, status) && matchesConfidenceFilter(h, confidence));
      if (visible.length === 0) continue;
      const held = grossCents(mine.filter(isPending));

      const lane = visible.filter((h) => h.in_lane);
      const rest = visible.filter((h) => !h.in_lane);
      const groups = new Map<string, HoldView[]>();
      if (grouped) {
        for (const h of rest) {
          if (h.status !== "open" || !isGroupable(h)) continue;
          groups.set(h.group_key, [...(groups.get(h.group_key) ?? []), h]);
        }
      }
      const buckets: Bucket[] = [];
      if (lane.length > 0) buckets.push({ kind: "lane", key: `${entity.id}:lane`, holds: lane });
      const placed = new Set<string>();
      for (const h of rest) {
        const group = h.status === "open" && isGroupable(h) ? groups.get(h.group_key) : undefined;
        if (group && group.length >= 2) {
          if (placed.has(h.group_key)) continue;
          placed.add(h.group_key);
          buckets.push({ kind: "group", key: `${entity.id}:g:${h.group_key}`, holds: group });
        } else {
          buckets.push({ kind: "single", key: h.id, holds: [h] });
        }
      }
      out.push({ entity, holds: visible, buckets, held_cents: held });
    }
    return out;
  }, [entities, scoped, status, confidence, grouped]);

  const flat = useMemo(() => sections.flatMap((s) => s.buckets.flatMap((b) => b.holds.map((h) => h.id))), [sections]);
  const holdById = useMemo(() => new Map(holds.map((h) => [h.id, h])), [holds]);

  // The selected line. When it leaves the list (approved, routed, dismissed) the line that took its place is selected.
  const selectedIndex = selection ? flat.indexOf(selection.id) : -1;
  const activeId =
    flat.length === 0
      ? null
      : selectedIndex >= 0
        ? selection!.id
        : selection
          ? flat[Math.min(selection.index, flat.length - 1)]
          : isDesktop
            ? flat[0]
            : null;
  const active = activeId ? (holdById.get(activeId) ?? null) : null;
  const activeEntity = active ? entityById.get(active.entity_id) : undefined;

  function select(id: ID) {
    if (!isDesktop && id === activeId) {
      setSelection(null);
      return;
    }
    setSelection({ id, index: Math.max(0, flat.indexOf(id)) });
  }

  function move(delta: 1 | -1) {
    if (flat.length === 0) return;
    const idx = activeId ? flat.indexOf(activeId) : -1;
    const next = idx < 0 ? (delta > 0 ? 0 : flat.length - 1) : Math.min(flat.length - 1, Math.max(0, idx + delta));
    const id = flat[next];
    setSelection({ id, index: next });
    requestAnimationFrame(() => document.getElementById(`hold-${id}`)?.scrollIntoView({ block: "nearest" }));
  }

  function routeActive(audience: "client" | "internal") {
    if (!active || !activeEntity) return;
    if (active.status !== "open") {
      toast.message("Only an open line can be routed to a question.");
      return;
    }
    setRoute({ holds: [active], entity: activeEntity, audience });
  }

  // J and K move, A approves, R toggles the standing rule, Q routes to client questions.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target;
      if (target instanceof HTMLElement && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      const key = e.key.toLowerCase();
      if (key === "j") move(1);
      else if (key === "k") move(-1);
      else if (key === "a" || key === "r" || key === "q") {
        if (e.repeat) return;
        if (!active) return;
        if (key === "q") routeActive("client");
        else if (!isPending(active)) toast.message("This line is already decided. Reopen it to change the decision.");
        else if (key === "a") panelRef.current?.approve();
        else panelRef.current?.toggleRule();
      } else return;
      e.preventDefault();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const accountOptions = accounts.filter((a) => entityFilter === "all" || a.entity_id === entityFilter);
  const heldSections = entities
    .map((e) => ({ entity: e, cents: grossCents(scoped.filter((h) => h.entity_id === e.id && isPending(h))) }))
    .filter((x) => x.cents > 0);

  const panel =
    active && activeEntity ? (
      <HoldPanel
        ref={panelRef}
        hold={active}
        entity={activeEntity}
        account={accountById.get(active.account_id)}
        onRoute={routeActive}
        onDismiss={() => setDismiss(active)}
      />
    ) : null;

  const renderCard = (h: HoldView) => (
    <div key={h.id} className="space-y-2">
      <HoldCard hold={h} account={accountById.get(h.account_id)} selected={h.id === activeId} onSelect={() => select(h.id)} />
      {!isDesktop && h.id === activeId ? panel : null}
    </div>
  );

  return (
    <div className="space-y-4">
      {/* Summary */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-[repeat(4,minmax(0,1fr))_minmax(0,1.7fr)]">
        <Chip label="Open" value={counts.open} tone="warn" active={status === "open"} onClick={() => changeStatus("open")} />
        <Chip label="With client" value={counts.client} active={status === "client"} onClick={() => changeStatus("client")} />
        <Chip label="Internal" value={counts.internal} active={status === "internal"} onClick={() => changeStatus("internal")} />
        <Chip label="Approved" value={counts.approved} tone="ok" active={status === "approved"} onClick={() => changeStatus("approved")} />
        <div data-testid="held-total" className="card-surface col-span-2 px-3 py-2 sm:col-span-4 xl:col-span-1">
          <div className="text-xs font-medium text-muted-foreground" title="Sum of the absolute amounts of lines still open or waiting on a question. Money in and money out are not netted, and entities are not added together.">
            Dollars held, by entity
          </div>
          {heldSections.length === 0 ? (
            <div className="num mt-0.5 text-xl font-semibold text-ok">{formatUsd(0)}</div>
          ) : (
            <ul className="mt-1 space-y-0.5">
              {heldSections.map(({ entity, cents }) => (
                <li key={entity.id} className="flex items-baseline justify-between gap-3 text-sm">
                  <span className="truncate text-muted-foreground">{entity.short_name}</span>
                  <Money cents={cents} symbol className="font-semibold" />
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {/* Filters */}
      <div className="card-surface flex flex-col gap-3 px-3 py-2.5 lg:flex-row lg:items-center">
        <div className="grid flex-1 grid-cols-2 gap-2 sm:grid-cols-4">
          <NativeSelect
            aria-label="Entity"
            value={entityFilter}
            onChange={(e) => {
              const next = e.target.value;
              setEntityFilter(next);
              if (accountFilter !== "all" && next !== "all" && accountById.get(accountFilter)?.entity_id !== next) setAccountFilter("all");
              setSelection(null);
            }}
          >
            <option value="all">All entities</option>
            {entities.map((e) => (
              <option key={e.id} value={e.id}>
                {e.short_name}
              </option>
            ))}
          </NativeSelect>
          <NativeSelect
            aria-label="Account"
            value={accountFilter}
            onChange={(e) => {
              setAccountFilter(e.target.value);
              setSelection(null);
            }}
          >
            <option value="all">All accounts</option>
            {accountOptions.map((a) => (
              <option key={a.id} value={a.id}>
                {entityFilter === "all" ? `${entityById.get(a.entity_id)?.short_name ?? ""} ` : ""}
                {a.name} {maskAccount(a.mask)}
              </option>
            ))}
          </NativeSelect>
          <NativeSelect aria-label="Status" value={status} onChange={(e) => changeStatus(e.target.value as StatusFilter)}>
            {STATUS_FILTERS.map((s) => (
              <option key={s} value={s}>
                {STATUS_FILTER_LABEL[s]}
              </option>
            ))}
          </NativeSelect>
          <NativeSelect
            aria-label="Confidence"
            value={confidence}
            onChange={(e) => {
              setConfidence(e.target.value as ConfidenceFilter);
              setSelection(null);
            }}
          >
            {CONFIDENCE_FILTERS.map((s) => (
              <option key={s} value={s}>
                {CONFIDENCE_FILTER_LABEL[s]}
              </option>
            ))}
          </NativeSelect>
        </div>
        <CheckRow
          id="group-repetitive"
          checked={grouped}
          onChange={(v) => {
            setGrouped(v);
            setSelection(null);
          }}
          className="shrink-0 items-center text-xs font-medium"
        >
          Group repetitive charges
        </CheckRow>
        <div data-testid="shortcut-legend" className="hidden shrink-0 items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground sm:flex sm:flex-wrap">
          <span>
            <span className="kbd">J</span> <span className="kbd">K</span> move
          </span>
          <span>
            <span className="kbd">A</span> approve
          </span>
          <span>
            <span className="kbd">R</span> save as rule
          </span>
          <span>
            <span className="kbd">Q</span> ask client
          </span>
        </div>
      </div>

      <ClaudeImprove
        accounts={accounts.filter((a) => (entityFilter === "all" || a.entity_id === entityFilter) && (accountFilter === "all" || a.id === accountFilter))}
        entities={entities}
        llmReady={llmReady}
      />

      {/* Queue and detail */}
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(24rem,30rem)]">
        <div className="min-w-0 space-y-6" data-testid="hold-list">
          {flat.length === 0 ? (
            <section className="card-surface">
              <EmptyState
                icon={<Inbox />}
                title={
                  holds.length === 0
                    ? `No held lines in ${periodLabel(period, { long: true })}`
                    : status === "open"
                      ? "No open lines here"
                      : "Nothing matches these filters"
                }
                description={
                  holds.length === 0
                    ? "Lines land here when a statement is tied out and a line has no match or no supported category."
                    : `In this scope: ${plural(counts.open, "open line")}, ${counts.client} with the client, ${counts.internal} internal, ${counts.approved} approved, ${counts.dismissed} dismissed. Use the chips above to switch.`
                }
              />
            </section>
          ) : null}

          {sections.map((s) => (
              <section key={s.entity.id} data-testid={`entity-section-${s.entity.id}`} aria-label={s.entity.name} className="space-y-2">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 px-0.5">
                  <div className="flex items-center gap-2">
                    <h2 className="text-sm font-semibold">{s.entity.name}</h2>
                    {s.entity.client_code ? <Pill tone="idle">{s.entity.client_code}</Pill> : null}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {plural(s.holds.length, "line")} shown, <Money cents={s.held_cents} symbol className="font-medium text-foreground" /> still held
                  </div>
                </div>

                {s.buckets.map((b) =>
                  b.kind === "single" ? (
                    renderCard(b.holds[0])
                  ) : b.kind === "lane" ? (
                    <div key={b.key} data-testid="lane-group" className="space-y-2 rounded-xl border border-ai-line bg-ai-soft/60 p-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0 text-xs text-foreground/75">
                          <span className="font-semibold text-ai">Pre-approved lane. </span>
                          {plural(b.holds.length, "line")} matched by a pre-approved standing rule
                          {s.entity.auto_lane_under_cents !== null ? `, each under ${formatUsd(s.entity.auto_lane_under_cents)}` : ""},{" "}
                          <GroupTotal holds={b.holds} />. Nothing was approved automatically.
                        </div>
                        <Button
                          size="sm"
                          disabled={pending}
                          data-testid="lane-approve"
                          onClick={() => run(() => approveLaneAction(b.holds.map((h) => h.id)))}
                        >
                          Approve all {b.holds.length}
                        </Button>
                      </div>
                      {b.holds.map(renderCard)}
                    </div>
                  ) : (
                    <div key={b.key} data-testid="charge-group" className="space-y-2 rounded-xl border border-border bg-muted/50 p-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0 text-xs text-muted-foreground">
                          <span className="font-semibold text-foreground">{b.holds[0].group_key}. </span>
                          {b.holds.length} repetitive charges, <GroupTotal holds={b.holds} />
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          <Button size="xs" variant="outline" disabled={pending} data-testid="group-approve" onClick={() => setBulk({ holds: b.holds, entity: s.entity })}>
                            Approve group
                          </Button>
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={pending}
                            data-testid="group-route"
                            onClick={() => setRoute({ holds: b.holds, entity: s.entity, audience: "client" })}
                          >
                            Ask once for all {b.holds.length}
                          </Button>
                        </div>
                      </div>
                      {b.holds.map(renderCard)}
                    </div>
                  ),
                )}
              </section>
          ))}
        </div>

        {isDesktop ? (
          <div className="scroll-thin sticky top-[4.5rem] max-h-[calc(100dvh-5.5rem)] overflow-y-auto rounded-xl">
            {panel ?? (
              <section className="card-surface">
                <EmptyState title="No line selected" description="Choose a held line on the left to classify and approve it." />
              </section>
            )}
          </div>
        ) : null}
      </div>

      <RouteDialog request={route} onClose={() => setRoute(null)} />
      <DismissDialog hold={dismiss} onClose={() => setDismiss(null)} />
      <BulkApproveDialog request={bulk} onClose={() => setBulk(null)} />
    </div>
  );

  function changeStatus(next: StatusFilter) {
    setStatus(next);
    setSelection(null);
  }
}
