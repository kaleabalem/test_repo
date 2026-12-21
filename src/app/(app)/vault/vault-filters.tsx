"use client";

import { useRouter } from "next/navigation";
import { useId, useTransition } from "react";

import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

export interface FilterOption {
  value: string;
  label: string;
}

/**
 * Filters for the document table. The state lives in the URL
 * (?type=&entity=&all=1, next to ?period=), so a filtered view can be linked
 * and survives a refresh. The current values come from the server page.
 */
export function VaultFilters({
  type,
  entity,
  allPeriods,
  period,
  periodText,
  typeGroups,
  types,
  entities,
}: {
  type: string;
  entity: string;
  allPeriods: boolean;
  /** Set only when the page is showing a month other than the one in the top bar. */
  period: string | null;
  periodText: string;
  typeGroups: FilterOption[];
  types: FilterOption[];
  entities: FilterOption[];
}) {
  const router = useRouter();
  const ids = useId();
  const [pending, start] = useTransition();

  function go(next: { type?: string; entity?: string; all?: boolean }) {
    const params = new URLSearchParams();
    if (period) params.set("period", period);
    const t = next.type ?? type;
    const e = next.entity ?? entity;
    const a = next.all ?? allPeriods;
    if (t !== "all") params.set("type", t);
    if (e !== "all") params.set("entity", e);
    if (a) params.set("all", "1");
    const query = params.toString();
    start(() => router.replace(query ? `/vault?${query}` : "/vault", { scroll: false }));
  }

  return (
    <div className={cn("flex flex-wrap items-center gap-x-3 gap-y-2", pending && "opacity-70")}>
      <Select value={type} onValueChange={(v) => go({ type: v })}>
        <SelectTrigger size="sm" className="w-44 bg-card" aria-label="Filter by document type">
          <SelectValue placeholder="All types" />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            <SelectItem value="all">All types</SelectItem>
            {typeGroups.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
              </SelectItem>
            ))}
          </SelectGroup>
          {types.length > 0 ? (
            <>
              <SelectSeparator />
              <SelectGroup>
                <SelectLabel>One type</SelectLabel>
                {types.map((o) => (
                  <SelectItem key={o.value} value={o.value}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </>
          ) : null}
        </SelectContent>
      </Select>
      <Select value={entity} onValueChange={(v) => go({ entity: v })}>
        <SelectTrigger size="sm" className="w-44 bg-card" aria-label="Filter by entity">
          <SelectValue placeholder="All entities" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">All entities</SelectItem>
          {entities.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <div className="flex items-center gap-2">
        <Switch id={`${ids}-all`} checked={allPeriods} onCheckedChange={(v) => go({ all: v })} />
        <Label htmlFor={`${ids}-all`} className="text-xs font-normal text-foreground/80">
          All months{allPeriods ? "" : ` (showing ${periodText})`}
        </Label>
      </div>
    </div>
  );
}
