"use client";

import { Camera } from "lucide-react";
import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";

import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

import { saveDraftAction } from "./actions";

/** One entity at a time: drafts never mix entities. */
export function EntityPicker({
  entities,
  value,
}: {
  entities: { id: string; name: string; drafts: number }[];
  value: string;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <Select
      value={value}
      disabled={pending}
      onValueChange={(id) => start(() => router.push(`/drafts?entity=${encodeURIComponent(id)}`))}
    >
      <SelectTrigger className="w-full bg-card sm:w-80" aria-label="Entity">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {entities.map((e) => (
          <SelectItem key={e.id} value={e.id}>
            {e.name}
            <span className="text-muted-foreground">
              {e.drafts === 0 ? "no drafts" : e.drafts === 1 ? "1 draft" : `${e.drafts} drafts`}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** "Save Draft N": asks for an optional label, then freezes the current categorization. */
export function SaveDraftButton({
  entityId,
  entityName,
  period,
  periodText,
  nextNo,
  lineCount,
  previousNo,
  changedSincePrevious,
}: {
  entityId: string;
  entityName: string;
  period: string;
  periodText: string;
  nextNo: number;
  lineCount: number;
  previousNo: number | null;
  changedSincePrevious: number;
}) {
  const uid = useId();
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState("");
  const { pending, run } = useAction();

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (pending) return;
    run(() => saveDraftAction(entityId, period, label), {
      onDone: () => {
        setLabel("");
        setOpen(false);
      },
    });
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" disabled={lineCount === 0}>
          <Camera />
          Save Draft {nextNo}
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Save Draft {nextNo}</DialogTitle>
            <DialogDescription>
              Freezes how all {lineCount.toLocaleString("en-US")} statement lines of {entityName} are categorized for{" "}
              {periodText}.{" "}
              {previousNo === null
                ? "This is the first draft, so there is nothing to compare it against yet."
                : changedSincePrevious === 0
                  ? `Nothing has changed since Draft ${previousNo}, so the change log will be empty.`
                  : `${changedSincePrevious.toLocaleString("en-US")} ${changedSincePrevious === 1 ? "line has" : "lines have"} changed since Draft ${previousNo} and will be written to the change log.`}{" "}
              A saved draft cannot be edited or deleted.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor={`${uid}-label`}>Label (optional)</Label>
            <Input
              id={`${uid}-label`}
              value={label}
              maxLength={80}
              placeholder="After client answers"
              onChange={(e) => setLabel(e.target.value)}
              autoComplete="off"
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending}>
              {pending ? "Saving..." : `Save Draft ${nextNo}`}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
