"use client";

import { Trash2 } from "lucide-react";
import { useState } from "react";

import { useAction } from "@/components/app/use-action";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";

import { createMilestoneAction, removeMilestoneAction, updateMilestoneAction } from "./actions";
import {
  KIND_LABEL,
  MILESTONE_KINDS,
  RECURRENCE_LABEL,
  RECURRENCES,
  type MilestoneInput,
  type MilestoneKind,
  type Recurrence,
} from "./model";

export interface MilestoneRow extends MilestoneInput {
  id: string;
}

export interface ClientOption {
  id: string;
  name: string;
  code: string;
}

export interface EntityOption {
  id: string;
  client_id: string;
  name: string;
  excluded: boolean;
}

export type MilestoneDialogState = { mode: "create"; date: string } | { mode: "edit"; milestone: MilestoneRow };

const NONE = "none";

export function MilestoneDialog({
  state,
  onClose,
  clients,
  entities,
}: {
  state: MilestoneDialogState | null;
  onClose: () => void;
  clients: ClientOption[];
  entities: EntityOption[];
}) {
  return (
    <Dialog open={state !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      {state ? (
        <MilestoneForm
          // A fresh form for each milestone, so nothing carries over from the last one.
          key={state.mode === "edit" ? state.milestone.id : `new-${state.date}`}
          state={state}
          onClose={onClose}
          clients={clients}
          entities={entities}
        />
      ) : null}
    </Dialog>
  );
}

function MilestoneForm({
  state,
  onClose,
  clients,
  entities,
}: {
  state: MilestoneDialogState;
  onClose: () => void;
  clients: ClientOption[];
  entities: EntityOption[];
}) {
  const editing = state.mode === "edit" ? state.milestone : null;
  const { pending, run } = useAction();
  const [title, setTitle] = useState(editing?.title ?? "");
  const [date, setDate] = useState(editing?.event_date ?? (state.mode === "create" ? state.date : ""));
  const [kind, setKind] = useState<MilestoneKind>(editing?.kind ?? "custom");
  const [recurrence, setRecurrence] = useState<Recurrence>(editing?.recurrence ?? "none");
  const [clientId, setClientId] = useState<string>(editing?.client_id ?? NONE);
  const [entityId, setEntityId] = useState<string>(editing?.entity_id ?? NONE);
  const [notes, setNotes] = useState(editing?.notes ?? "");
  const [confirmRemove, setConfirmRemove] = useState(false);

  // A tax or reporting milestone stays one: it can be edited but never turned into a removable note.
  const kinds = editing && editing.kind !== "custom" ? MILESTONE_KINDS.filter((k) => k !== "custom") : MILESTONE_KINDS;
  const removable = editing?.kind === "custom";
  const clientEntities = entities.filter((e) => e.client_id === clientId);

  const input: MilestoneInput = {
    title,
    event_date: date,
    kind,
    recurrence,
    client_id: clientId === NONE ? null : clientId,
    entity_id: entityId === NONE ? null : entityId,
    notes: notes.trim() ? notes : null,
  };
  const canSave = title.trim().length > 0 && date.length > 0 && !pending;

  const save = () => {
    if (!canSave) return;
    run(() => (editing ? updateMilestoneAction(editing.id, input) : createMilestoneAction(input)), { onDone: onClose });
  };

  return (
    <DialogContent className="sm:max-w-lg">
      <form
        className="grid gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <DialogHeader>
          <DialogTitle>{editing ? "Edit milestone" : "Add milestone"}</DialogTitle>
          <DialogDescription>
            {editing && !removable
              ? "Tax and reporting milestones can be edited but not removed."
              : "A tax, reporting or custom date on the practice calendar."}
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-1.5">
          <Label htmlFor="ms-title">Title</Label>
          <Input
            id="ms-title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={140}
            placeholder="Q1 estimated tax payments due"
            autoFocus
            required
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="grid gap-1.5">
            <Label htmlFor="ms-date">{recurrence === "none" ? "Date" : "First date"}</Label>
            <Input id="ms-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} required className="num" />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="ms-recurrence">Repeats</Label>
            <Select value={recurrence} onValueChange={(v) => setRecurrence(v as Recurrence)}>
              <SelectTrigger id="ms-recurrence" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {RECURRENCES.map((r) => (
                  <SelectItem key={r} value={r}>
                    {RECURRENCE_LABEL[r]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          <div className="grid gap-1.5">
            <Label htmlFor="ms-kind">Kind</Label>
            <Select value={kind} onValueChange={(v) => setKind(v as MilestoneKind)}>
              <SelectTrigger id="ms-kind" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {kinds.map((k) => (
                  <SelectItem key={k} value={k}>
                    {KIND_LABEL[k]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="ms-client">Client</Label>
            <Select
              value={clientId}
              onValueChange={(v) => {
                setClientId(v);
                setEntityId(NONE);
              }}
            >
              <SelectTrigger id="ms-client" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE}>All clients</SelectItem>
                {clients.map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="ms-entity">Entity</Label>
            <Select value={entityId} onValueChange={setEntityId} disabled={clientId === NONE || clientEntities.length === 0}>
              <SelectTrigger id="ms-entity" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE}>All entities</SelectItem>
                {clientEntities.map((e) => (
                  <SelectItem key={e.id} value={e.id}>
                    {e.name}
                    {e.excluded ? " (excluded)" : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="ms-notes">Notes</Label>
          <Textarea
            id="ms-notes"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            maxLength={1000}
            rows={3}
            placeholder="Optional"
          />
        </div>

        <DialogFooter className="sm:justify-between">
          {removable && editing ? (
            confirmRemove ? (
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">Remove this milestone?</span>
                <Button
                  type="button"
                  variant="destructive"
                  disabled={pending}
                  onClick={() => run(() => removeMilestoneAction(editing.id), { onDone: onClose })}
                >
                  Remove
                </Button>
                <Button type="button" variant="ghost" disabled={pending} onClick={() => setConfirmRemove(false)}>
                  Keep
                </Button>
              </div>
            ) : (
              <Button type="button" variant="ghost" className="text-muted-foreground" disabled={pending} onClick={() => setConfirmRemove(true)}>
                <Trash2 /> Remove
              </Button>
            )
          ) : (
            <span />
          )}
          <div className="flex flex-col-reverse gap-2 sm:flex-row">
            <Button type="button" variant="outline" disabled={pending} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!canSave}>
              {pending ? "Saving..." : editing ? "Save milestone" : "Add milestone"}
            </Button>
          </div>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
