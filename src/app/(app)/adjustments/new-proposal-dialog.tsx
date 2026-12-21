"use client";

import { Plus } from "lucide-react";
import { useId, useState } from "react";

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
import { Textarea } from "@/components/ui/textarea";

import { createAdjustmentAction } from "./actions";

export interface ProposalEntity {
  id: string;
  name: string;
  /** Chart of accounts names, offered as suggestions for the from and to accounts. */
  accounts: string[];
}

const EMPTY = { qboRowRef: "", txnDate: "", description: "", fromAccount: "", toAccount: "", amount: "", reason: "" };

/** A manual proposal written by the CPA. It lands in the queue as proposed, like any other. */
export function NewProposalDialog({
  entities,
  period,
  periodText,
}: {
  entities: ProposalEntity[];
  period: string;
  periodText: string;
}) {
  const uid = useId();
  const [open, setOpen] = useState(false);
  const [entityId, setEntityId] = useState(entities[0]?.id ?? "");
  const [form, setForm] = useState(EMPTY);
  const { pending, run } = useAction();

  const entity = entities.find((e) => e.id === entityId);
  const set = (key: keyof typeof EMPTY) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setForm((f) => ({ ...f, [key]: e.target.value }));
  const complete =
    Boolean(entityId) &&
    form.description.trim() !== "" &&
    form.fromAccount.trim() !== "" &&
    form.toAccount.trim() !== "" &&
    form.amount.trim() !== "" &&
    form.reason.trim() !== "";

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!complete || pending) return;
    run(() => createAdjustmentAction({ entityId, period, ...form }), {
      onDone: () => {
        setForm(EMPTY);
        setOpen(false);
      },
    });
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" disabled={entities.length === 0}>
          <Plus />
          New proposal
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>New proposed adjustment</DialogTitle>
            <DialogDescription>
              For {periodText}. This only adds a proposal to the queue. Nothing is posted to QBO.
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor={`${uid}-entity`}>Entity</Label>
              <Select value={entityId} onValueChange={setEntityId}>
                <SelectTrigger id={`${uid}-entity`} className="w-full">
                  <SelectValue placeholder="Choose an entity" />
                </SelectTrigger>
                <SelectContent>
                  {entities.map((e) => (
                    <SelectItem key={e.id} value={e.id}>
                      {e.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label htmlFor={`${uid}-ref`}>QBO row ref</Label>
                <Input
                  id={`${uid}-ref`}
                  className="num"
                  placeholder="TD-2075"
                  maxLength={40}
                  value={form.qboRowRef}
                  onChange={set("qboRowRef")}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor={`${uid}-date`}>Transaction date</Label>
                <Input id={`${uid}-date`} type="date" className="num" value={form.txnDate} onChange={set("txnDate")} />
              </div>
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor={`${uid}-desc`}>Description</Label>
              <Input
                id={`${uid}-desc`}
                placeholder="Recode equipment purchase out of office supplies"
                maxLength={200}
                value={form.description}
                onChange={set("description")}
                required
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <Label htmlFor={`${uid}-from`}>From account</Label>
                <Input
                  id={`${uid}-from`}
                  list={`${uid}-coa`}
                  placeholder="Where it is booked now"
                  value={form.fromAccount}
                  onChange={set("fromAccount")}
                  required
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor={`${uid}-to`}>To account</Label>
                <Input
                  id={`${uid}-to`}
                  list={`${uid}-coa`}
                  placeholder="Where it belongs"
                  value={form.toAccount}
                  onChange={set("toAccount")}
                  required
                />
              </div>
              <datalist id={`${uid}-coa`}>
                {(entity?.accounts ?? []).map((name) => (
                  <option key={name} value={name} />
                ))}
              </datalist>
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor={`${uid}-amount`}>Amount</Label>
              <Input
                id={`${uid}-amount`}
                className="num"
                inputMode="decimal"
                placeholder="1,250.00"
                value={form.amount}
                onChange={set("amount")}
                required
              />
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor={`${uid}-reason`}>Reason</Label>
              <Textarea
                id={`${uid}-reason`}
                placeholder="What supports this: the document, QBO memo, standing rule or client answer."
                maxLength={1000}
                value={form.reason}
                onChange={set("reason")}
                required
              />
            </div>
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!complete || pending}>
              {pending ? "Adding..." : "Add proposal"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
