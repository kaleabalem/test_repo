"use client";

import { Pencil, Plus } from "lucide-react";
import { useState } from "react";

import { EmptyState } from "@/components/app/page-header";
import { Pill } from "@/components/app/pill";
import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { StandingRule } from "@/lib/db/types";
import { formatDate } from "@/lib/format";
import { cn } from "@/lib/utils";

import { toggleRuleAction } from "./actions";
import { RuleDialog } from "./rule-dialog";
import { amountRangeLabel, DIRECTION_SHORT, MATCH_FIELD_LABEL, MATCH_TYPE_LABEL, type RuleEntityView } from "./rule-logic";

/** The standing rules of ONE entity. Each entity gets its own table: rules are never listed across entities. */
export function RulesTable({ entity, rules }: { entity: RuleEntityView; rules: StandingRule[] }) {
  const [editing, setEditing] = useState<StandingRule | null>(null);
  const [creating, setCreating] = useState(false);
  const { pending, run } = useAction();
  const accountLabel = new Map(entity.accounts.map((a) => [a.id, a.label]));
  const canEdit = !entity.is_excluded;

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold">Standing rules of {entity.short_name}</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {rules.length === 0
              ? "No rules yet."
              : `${rules.filter((r) => r.is_active).length} active, ${rules.filter((r) => !r.is_active).length} inactive. Rules are deactivated, never deleted.`}
          </p>
        </div>
        {canEdit ? (
          <Button size="sm" onClick={() => setCreating(true)} data-testid={`new-rule-${entity.id}`}>
            <Plus />
            New rule
          </Button>
        ) : null}
      </div>

      {rules.length === 0 ? (
        <EmptyState
          className="py-10"
          title="No standing rules for this entity"
          description="Create one here, save one while approving a held line, or accept a Rule Radar suggestion."
        />
      ) : (
        <Table className="text-[13px]">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="pl-4">Rule</TableHead>
              <TableHead>Pattern and match type</TableHead>
              <TableHead>Direction, amount, account</TableHead>
              <TableHead>Category and memo parts</TableHead>
              <TableHead>Applied</TableHead>
              <TableHead>Status and lane</TableHead>
              <TableHead className="pr-4 text-right">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rules.map((r) => (
              <TableRow key={r.id} data-testid={`rule-row-${r.id}`} className={cn(!r.is_active && "text-muted-foreground")}>
                <TableCell className="min-w-36 pl-4 align-top whitespace-normal">
                  <div className={cn("font-medium", r.is_active && "text-foreground")}>{r.name}</div>
                  <div className="text-[11px] text-muted-foreground">
                    {r.created_from_hold_id ? "From a held line" : "Created"} by {r.created_by || "the CPA"}
                  </div>
                </TableCell>
                <TableCell className="min-w-40 align-top whitespace-normal">
                  <div className="font-mono text-xs break-all">{r.pattern}</div>
                  <div className="text-[11px] text-muted-foreground">
                    {MATCH_TYPE_LABEL[r.match_type]}, {MATCH_FIELD_LABEL[r.match_field].toLowerCase()}
                  </div>
                </TableCell>
                <TableCell className="min-w-36 align-top whitespace-normal">
                  <div>
                    {DIRECTION_SHORT[r.direction]}, <span className="num">{amountRangeLabel(r.amount_min_cents, r.amount_max_cents).toLowerCase()}</span>
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    {r.account_id ? `Only ${accountLabel.get(r.account_id) ?? "an account that is no longer active"}` : "All accounts"}
                  </div>
                </TableCell>
                <TableCell className="min-w-56 align-top whitespace-normal">
                  <div className={cn("font-medium", r.is_active && "text-foreground")}>{r.target_category}</div>
                  <div className="font-mono text-[11px] break-words text-muted-foreground">
                    {r.event || "GENERAL"} | {r.bucket} | {r.payee_label} | {r.detail_template}
                  </div>
                </TableCell>
                <TableCell className="align-top">
                  <div>
                    <span className="num">{r.times_applied.toLocaleString("en-US")}</span> {r.times_applied === 1 ? "time" : "times"}
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    {r.last_applied_on ? (
                      <>
                        Last <span className="num">{formatDate(r.last_applied_on, { year: true })}</span>
                      </>
                    ) : (
                      "Never applied"
                    )}
                  </div>
                </TableCell>
                <TableCell className="align-top">
                  <Pill tone={r.is_active ? "ok" : "idle"} dot={r.is_active}>
                    {r.is_active ? "Active" : "Inactive"}
                  </Pill>
                  <div className="mt-1 text-[11px] text-muted-foreground" data-lane={r.pre_approved ? "pre_approved" : "one_by_one"}>
                    {r.pre_approved ? <span className="font-medium text-ai">Pre-approved lane</span> : "One by one"}
                  </div>
                </TableCell>
                <TableCell className="pr-4 text-right align-top">
                  {canEdit ? (
                    <div className="flex justify-end gap-1.5">
                      <Button size="xs" variant="outline" onClick={() => setEditing(r)} aria-label={`Edit ${r.name}`}>
                        <Pencil />
                        Edit
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={pending}
                        onClick={() => run(() => toggleRuleAction(r.id, !r.is_active))}
                        aria-label={`${r.is_active ? "Deactivate" : "Reactivate"} ${r.name}`}
                      >
                        {r.is_active ? "Deactivate" : "Reactivate"}
                      </Button>
                    </div>
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      <RuleDialog entity={entity} open={creating} onOpenChange={setCreating} />
      <RuleDialog entity={entity} rule={editing} open={editing !== null} onOpenChange={(open) => !open && setEditing(null)} />
    </>
  );
}
