"use client";

import { Archive, ArchiveRestore, Pencil, Plus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { useAction } from "@/components/app/use-action";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import type { Client } from "@/lib/db/types";
import type { ClientInput } from "@/lib/services/registry";

import { createClientAction, setClientArchivedAction, updateClientAction } from "./actions";
import { FormGroup, SelectField, SwitchField, TextAreaField, TextField } from "./form-kit";
import { FormBody, FormOverlay } from "./form-shell";
import { CLIENT_KIND_LABEL, optionsOf } from "./options";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const KIND_OPTIONS = optionsOf(CLIENT_KIND_LABEL);

function initial(client?: Client): ClientInput {
  return {
    name: client?.name ?? "",
    code: client?.code ?? "",
    kind: client?.kind ?? "business",
    music_modules_enabled: client?.music_modules_enabled ?? false,
    primary_contact_name: client?.primary_contact_name ?? "",
    primary_contact_email: client?.primary_contact_email ?? "",
    manager_name: client?.manager_name ?? "",
    manager_email: client?.manager_email ?? "",
    bookkeeper_name: client?.bookkeeper_name ?? "",
    bookkeeper_email: client?.bookkeeper_email ?? "",
    notes: client?.notes ?? "",
  };
}

/** "Marlowe Vance" becomes MV, "Larkspur Design Co." becomes LDC. */
function suggestCode(name: string): string {
  const words = name
    .toUpperCase()
    .replace(/[^A-Z0-9 ]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return "";
  if (words.length === 1) return words[0].slice(0, 3);
  return words
    .map((w) => w[0])
    .join("")
    .slice(0, 4);
}

type Errors = Partial<Record<keyof ClientInput, string>>;

function validate(v: ClientInput): Errors {
  const e: Errors = {};
  if (!v.name.trim()) e.name = "Client name is required.";
  if (!/^[A-Za-z0-9]{2,6}$/.test(v.code.trim())) e.code = "2 to 6 letters or digits.";
  for (const key of ["primary_contact_email", "manager_email", "bookkeeper_email"] as const) {
    const value = v[key].trim();
    if (value && !EMAIL.test(value)) e[key] = "That does not look like an email address.";
  }
  return e;
}

/** Add a client, or edit an existing client's contacts, kind, modules and notes. */
export function ClientDialog({ client }: { client?: Client }) {
  return (
    <FormOverlay
      trigger={
        client ? (
          <Button variant="outline" className="bg-card">
            <Pencil /> Edit client
          </Button>
        ) : (
          <Button>
            <Plus /> Add client
          </Button>
        )
      }
    >
      {(close) => <ClientForm client={client} onDone={close} />}
    </FormOverlay>
  );
}

function ClientForm({ client, onDone }: { client?: Client; onDone: () => void }) {
  const router = useRouter();
  const { pending, run } = useAction();
  const [v, setV] = useState<ClientInput>(() => initial(client));
  // On a new client the code follows the name and the modules follow the kind, until either is set by hand.
  const [codeTouched, setCodeTouched] = useState(Boolean(client));
  const [musicTouched, setMusicTouched] = useState(Boolean(client));
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const set = <K extends keyof ClientInput>(key: K, value: ClientInput[K]) => setV((prev) => ({ ...prev, [key]: value }));
  const errors = validate(v);
  const shown = submitted ? errors : {};

  const submit = () => {
    setSubmitted(true);
    if (Object.keys(errors).length > 0) return;
    setError(null);
    if (client) {
      run(() => updateClientAction(client.id, v), { onDone, onError: setError });
    } else {
      run(() => createClientAction(v), {
        onError: setError,
        onDone: (data) => {
          onDone();
          if (data?.id) router.push(`/clients/${data.id}`);
        },
      });
    }
  };

  return (
    <FormBody
      title={client ? `Edit ${client.name}` : "Add client"}
      description={
        client
          ? "Contacts, client kind, modules and notes. Entities and accounts are edited on the client page."
          : "Start with the client. You add its entities and accounts on the next screen."
      }
      submitLabel={client ? "Save client" : "Add client"}
      pending={pending}
      error={error}
      onSubmit={submit}
      onCancel={onDone}
    >
      <FormGroup title="Client">
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_110px]">
          <TextField
            label="Client name"
            value={v.name}
            error={shown.name}
            autoFocus={!client}
            autoComplete="off"
            onChange={(name) =>
              setV((prev) => ({ ...prev, name, code: codeTouched ? prev.code : suggestCode(name) }))
            }
          />
          <TextField
            label="Code"
            value={v.code}
            error={shown.code}
            mono
            autoComplete="off"
            hint="Shown in dense tables."
            onChange={(code) => {
              setCodeTouched(true);
              set("code", code.toUpperCase());
            }}
          />
        </div>
        <SelectField
          label="Client kind"
          value={v.kind}
          options={KIND_OPTIONS}
          onChange={(kind) =>
            setV((prev) => ({
              ...prev,
              kind,
              music_modules_enabled: musicTouched ? prev.music_modules_enabled : kind === "touring_artist",
            }))
          }
        />
        <SwitchField
          label="Music and touring modules"
          hint="Show settlements, withholding tax, label advances, intercompany and loans for this client."
          checked={v.music_modules_enabled}
          onChange={(on) => {
            setMusicTouched(true);
            set("music_modules_enabled", on);
          }}
        />
      </FormGroup>

      <FormGroup title="Default contacts" description="Used as the default recipients for open items and monthly packages.">
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField label="Primary contact" value={v.primary_contact_name} onChange={(x) => set("primary_contact_name", x)} autoComplete="off" />
          <TextField
            label="Primary contact email"
            type="email"
            inputMode="email"
            value={v.primary_contact_email}
            error={shown.primary_contact_email}
            onChange={(x) => set("primary_contact_email", x)}
            autoComplete="off"
          />
          <TextField label="Manager" value={v.manager_name} onChange={(x) => set("manager_name", x)} autoComplete="off" />
          <TextField
            label="Manager email"
            type="email"
            inputMode="email"
            value={v.manager_email}
            error={shown.manager_email}
            onChange={(x) => set("manager_email", x)}
            autoComplete="off"
          />
          <TextField label="Bookkeeper" value={v.bookkeeper_name} onChange={(x) => set("bookkeeper_name", x)} autoComplete="off" />
          <TextField
            label="Bookkeeper email"
            type="email"
            inputMode="email"
            value={v.bookkeeper_email}
            error={shown.bookkeeper_email}
            onChange={(x) => set("bookkeeper_email", x)}
            autoComplete="off"
          />
        </div>
      </FormGroup>

      <FormGroup title="Notes">
        <TextAreaField
          label="Internal notes"
          value={v.notes}
          onChange={(x) => set("notes", x)}
          hint="For the practice only. Never exported or emailed."
          rows={3}
        />
      </FormGroup>
    </FormBody>
  );
}

/**
 * Archive, or restore, a client. Archiving hides the client from closes, the
 * calendar and the switcher. It never deletes anything, so it sits behind one
 * plain confirmation and can be undone.
 */
export function ArchiveClientButton({ client, size = "default" }: { client: Client; size?: "default" | "sm" }) {
  const { pending, run } = useAction();
  const [open, setOpen] = useState(false);

  if (client.is_archived) {
    return (
      <Button
        variant="outline"
        size={size}
        className="bg-card"
        disabled={pending}
        onClick={() => run(() => setClientArchivedAction(client.id, false))}
      >
        <ArchiveRestore /> Restore
      </Button>
    );
  }

  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger asChild>
        <Button variant="outline" size={size} className="bg-card">
          <Archive /> Archive
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Archive {client.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            The client leaves the close tracker, the calendar and the client switcher. Nothing is deleted: every statement, hold,
            rule and package is kept, and you can restore the client from Clients and Entities.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Keep active</AlertDialogCancel>
          <AlertDialogAction
            disabled={pending}
            onClick={(e) => {
              e.preventDefault();
              run(() => setClientArchivedAction(client.id, true), { onDone: () => setOpen(false) });
            }}
          >
            {pending ? "Archiving..." : "Archive client"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
