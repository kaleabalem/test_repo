"use client";

import { CheckCircle2, CircleAlert, FileText, FileUp, Sparkles, Trash2, UploadCloud } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { Callout, Pill, type Tone } from "@/components/app/pill";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { AccountType, DocType } from "@/lib/db/types";
import { periodLabel, plural, statementCloseDate } from "@/lib/format";
import { detectDocType, detectPeriod } from "@/lib/ingest/detect";
import {
  acceptedKinds,
  DOC_TYPE_LABEL,
  DOC_TYPE_ORDER,
  fileKind,
  isQboType,
  isRegisterType,
  isStatementType,
  MAX_UPLOAD_BYTES,
  needsAccount,
  needsPeriod,
  STAGED_FOLDER,
  stagedFileName,
  STORAGE_BUCKET,
  uploadLimit,
} from "@/lib/ingest/doc-types";
import type { CardAmounts } from "@/lib/ingest/statement-csv";
import { createSupabaseBrowserClient, supabaseBrowserConfig } from "@/lib/supabase/client";
import { cn } from "@/lib/utils";

import { BalancesDialog, type BalancesTarget } from "./balances-dialog";
import { JobProgress, type JobState } from "./job-progress";
import { formatSize, isPeriod } from "./model";

export interface UploadClient {
  id: string;
  name: string;
}
export interface UploadEntity {
  id: string;
  clientId: string;
  name: string;
  shortName: string;
  excluded: boolean;
}
export interface UploadAccount {
  id: string;
  entityId: string;
  name: string;
  /** Last four only. */
  mask: string;
  type: AccountType;
  closeDay: number;
  excluded: boolean;
  active: boolean;
}

type Phase = "ready" | "uploading" | "confirm" | "error" | "parsed" | "needs_review" | "queued" | "pending" | "stored";

/** A staged file older than this was left behind by an upload that never finished. */
const STALE_STAGED_MS = 6 * 60 * 60 * 1000;

interface Item {
  key: string;
  file: File;
  /** Why the detector suggested the type. */
  reason: string;
  /** Last-4 groups found in the file name or its title rows. */
  hints: string[];
  docType: DocType;
  entityId: string;
  /** The entity and account were prefilled from a last 4 found in the file. */
  matched: boolean;
  accountId: string;
  period: string;
  periodFromName: boolean;
  feedCutoff: string;
  cardAmounts: CardAmounts;
  markMissingInactive: boolean;
  phase: Phase;
  progress: number;
  message: string | null;
  notes: string[];
  job: JobState | null;
  documentId: string | null;
  /** The server stored a statement unread and will accept balances keyed by hand for it. */
  balancesByHand: boolean;
}

interface UploadResponse {
  ok?: boolean;
  error?: string;
  code?: string;
  message?: string;
  outcome?: "parsed" | "needs_review" | "queued" | "pending" | "stored";
  notes?: string[];
  document?: { id: string };
  job?: JobState | null;
  balances_by_hand?: boolean;
}

const PHASE: Record<Phase, { label: string; tone: Tone }> = {
  ready: { label: "Ready", tone: "idle" },
  uploading: { label: "Uploading", tone: "idle" },
  confirm: { label: "Confirm", tone: "warn" },
  error: { label: "Not uploaded", tone: "bad" },
  parsed: { label: "Parsed", tone: "ok" },
  needs_review: { label: "Needs review", tone: "warn" },
  queued: { label: "Claude reading", tone: "ai" },
  pending: { label: "Stored, not read", tone: "warn" },
  stored: { label: "Stored", tone: "idle" },
};

/** Uploads that are settled and can be cleared from the list. A PDF still being read stays. */
const FINISHED: Phase[] = ["parsed", "needs_review", "pending", "stored"];
const TEXT_EXT = /\.(csv|tsv|txt)$/i;

const FEED_CUTOFF_HELP = "The date through which QBO's register is complete. Statement lines after it are treated as waiting in For Review.";

let counter = 0;
const nextKey = () => `f${Date.now().toString(36)}${(counter += 1)}`;

function Pick({
  id,
  label,
  value,
  onChange,
  options,
  placeholder,
  disabled,
  invalid,
  className,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
  placeholder: string;
  disabled?: boolean;
  invalid?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("min-w-0 space-y-1", className)}>
      <Label htmlFor={id} className="text-xs text-foreground/80">
        {label}
      </Label>
      <Select value={value} onValueChange={onChange} disabled={disabled || options.length === 0}>
        <SelectTrigger id={id} className="w-full min-w-0 bg-card" aria-invalid={invalid ? true : undefined}>
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent>
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

export function UploadZone({
  clients,
  entities,
  accounts,
  defaultClientId,
  defaultPeriod,
  llmReady,
  directUpload,
  userId,
}: {
  clients: UploadClient[];
  entities: UploadEntity[];
  accounts: UploadAccount[];
  defaultClientId: string | null;
  defaultPeriod: string;
  llmReady: boolean;
  /** Sign-in mode: the browser sends each file straight to private storage, then asks the app to file it. */
  directUpload: boolean;
  /** The signed-in user's id: staged files go to that user's own folder. */
  userId: string;
}) {
  const router = useRouter();
  const limit = uploadLimit(directUpload);

  // Sign-in mode: clear staged files this user left behind, for example when a tab was closed
  // mid-upload. Only files more than six hours old, so an upload running in another tab is never touched.
  useEffect(() => {
    if (!directUpload || !userId) return;
    let cancelled = false;
    void (async () => {
      try {
        const bucket = createSupabaseBrowserClient().storage.from(STORAGE_BUCKET);
        const root = `${STAGED_FOLDER}/${userId}`;
        const { data: folders } = await bucket.list(root, { limit: 50 });
        const stale: string[] = [];
        for (const folder of folders ?? []) {
          if (cancelled) return;
          const { data: files } = await bucket.list(`${root}/${folder.name}`, { limit: 10 });
          for (const file of files ?? []) {
            const created = Date.parse(file.created_at ?? "");
            if (Number.isFinite(created) && Date.now() - created > STALE_STAGED_MS) stale.push(`${root}/${folder.name}/${file.name}`);
          }
        }
        if (stale.length > 0 && !cancelled) await bucket.remove(stale);
      } catch {
        // Best effort. A leftover staged file is private and is never treated as a document.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [directUpload, userId]);
  const ids = useId();
  const input = useRef<HTMLInputElement>(null);
  const firstClient = defaultClientId ?? clients[0]?.id ?? "";
  const firstEntity = (cid: string) => entities.find((e) => e.clientId === cid && !e.excluded)?.id ?? entities.find((e) => e.clientId === cid)?.id ?? "";

  const [clientId, setClientId] = useState(firstClient);
  const [entityId, setEntityId] = useState(() => firstEntity(firstClient));
  const [period, setPeriod] = useState(defaultPeriod);
  const [items, setItems] = useState<Item[]>([]);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [balances, setBalances] = useState<BalancesTarget | null>(null);

  const entityById = useMemo(() => new Map(entities.map((e) => [e.id, e])), [entities]);
  const accountById = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  const clientEntities = useMemo(() => entities.filter((e) => e.clientId === clientId), [entities, clientId]);
  const entityOptions = useMemo(() => clientEntities.map((e) => ({ value: e.id, label: e.excluded ? `${e.shortName} (excluded)` : e.shortName })), [clientEntities]);
  const accountOptions = useCallback(
    (eid: string) =>
      accounts
        .filter((a) => a.entityId === eid)
        .map((a) => ({ value: a.id, label: `${a.name} ...${a.mask}${a.excluded ? " (excluded)" : !a.active ? " (inactive)" : ""}` })),
    [accounts],
  );
  const typeOptions = useMemo(() => DOC_TYPE_ORDER.map((t) => ({ value: t, label: DOC_TYPE_LABEL[t] })), []);

  /** The account a last 4 in the file points to: one in the preferred entity, else the only one in the client. */
  const guess = useCallback(
    (hints: string[], cid: string, preferred: string): { entityId: string; accountId: string; matched: boolean } => {
      const inClient = accounts.filter((a) => a.active && hints.includes(a.mask) && entityById.get(a.entityId)?.clientId === cid);
      const inPreferred = inClient.filter((a) => a.entityId === preferred);
      const hit = inPreferred.length === 1 ? inPreferred[0] : inClient.length === 1 ? inClient[0] : null;
      return hit ? { entityId: hit.entityId, accountId: hit.id, matched: true } : { entityId: preferred, accountId: "", matched: false };
    },
    [accounts, entityById],
  );

  /** A statement's type follows the account it is for. */
  const typeFor = useCallback(
    (docType: DocType, accountId: string): DocType => {
      const account = accountById.get(accountId);
      if (!account || !isStatementType(docType)) return docType;
      return account.type === "credit_card" ? "card_statement" : "bank_statement";
    },
    [accountById],
  );

  const patch = useCallback((key: string, change: Partial<Item> | ((item: Item) => Partial<Item>)) => {
    setItems((list) => list.map((it) => (it.key === key ? { ...it, ...(typeof change === "function" ? change(it) : change) } : it)));
  }, []);

  async function addFiles(files: File[]) {
    if (files.length === 0) return;
    const added: Item[] = [];
    for (const file of files) {
      let head = "";
      if (TEXT_EXT.test(file.name) || file.type.startsWith("text/")) {
        try {
          head = await file.slice(0, 8192).text();
        } catch {
          head = "";
        }
      }
      const det = detectDocType(file.name, head);
      const named = detectPeriod(file.name);
      const place = needsAccount(det.doc_type) ? guess(det.mask_hints, clientId, entityId) : { entityId, accountId: "", matched: false };
      added.push({
        key: nextKey(),
        file,
        reason: det.reason,
        hints: det.mask_hints,
        docType: typeFor(det.doc_type, place.accountId),
        entityId: place.entityId,
        matched: place.matched,
        accountId: place.accountId,
        period: named ?? period,
        periodFromName: named !== null && named !== period,
        feedCutoff: "",
        cardAmounts: "auto",
        markMissingInactive: false,
        phase: "ready",
        progress: 0,
        message: null,
        notes: [],
        job: null,
        documentId: null,
        balancesByHand: false,
      });
    }
    setItems((list) => [...list, ...added]);
  }

  function changeClient(next: string) {
    const eid = firstEntity(next);
    setClientId(next);
    setEntityId(eid);
    // Files not yet uploaded move with the client: an entity always belongs to the chosen client.
    setItems((list) =>
      list.map((it) => {
        if (it.phase !== "ready" && it.phase !== "error") return it;
        const place = needsAccount(it.docType) ? guess(it.hints, next, eid) : { entityId: eid, accountId: "", matched: false };
        return { ...it, ...place, docType: typeFor(it.docType, place.accountId), phase: "ready", message: null };
      }),
    );
  }

  function changeEntity(next: string) {
    const previous = entityId;
    setEntityId(next);
    // Files still on the previous default follow it. Files matched to an account by their last 4 stay put.
    setItems((list) =>
      list.map((it) => {
        if (it.phase !== "ready" || it.matched || it.entityId !== previous) return it;
        const place = needsAccount(it.docType) ? guess(it.hints, clientId, next) : { entityId: next, accountId: "", matched: false };
        return { ...it, ...place, docType: typeFor(it.docType, place.accountId) };
      }),
    );
  }

  function changePeriod(next: string) {
    const previous = period;
    setPeriod(next);
    setItems((list) => list.map((it) => (it.phase === "ready" && !it.periodFromName && it.period === previous ? { ...it, period: next } : it)));
  }

  function problemOf(it: Item): string | null {
    if (it.file.size === 0) return "This file is empty.";
    if (it.file.size > limit.bytes) return `Larger than ${limit.label}. Split the file or export a shorter date range.`;
    if (!clientId) return "Pick the client.";
    if (!it.entityId) return "Pick the entity. Every file belongs to exactly one entity.";
    if (needsAccount(it.docType) && !it.accountId) return "Pick the account this file belongs to.";
    if (needsPeriod(it.docType) && !isPeriod(it.period)) return "Pick the month this file is for.";
    if (it.feedCutoff && !/^\d{4}-\d{2}-\d{2}$/.test(it.feedCutoff)) return "The feed cutoff date is not a date.";
    if (!acceptedKinds(it.docType).includes(fileKind(it.file.name, it.file.type))) {
      return isStatementType(it.docType)
        ? "Statements are read from the bank's CSV download or the PDF statement."
        : "QBO exports are read from CSV. In QBO, open the report, choose Export, then Export to CSV.";
    }
    return null;
  }

  /**
   * Sign-in mode: send the file straight to private storage under the user's own session, into
   * their own incoming folder. Resolves to the staged path, or null when storage did not take it.
   */
  async function stage(it: Item): Promise<string | null> {
    const config = supabaseBrowserConfig();
    if (!config || !userId) return null;
    let token: string | undefined;
    try {
      const { data } = await createSupabaseBrowserClient().auth.getSession();
      token = data.session?.access_token;
    } catch {
      token = undefined;
    }
    if (!token) return null;
    const path = `${STAGED_FOLDER}/${userId}/${crypto.randomUUID()}/${stagedFileName(it.file.name)}`;
    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `${config.url}/storage/v1/object/${STORAGE_BUCKET}/${path}`);
      xhr.setRequestHeader("apikey", config.key);
      xhr.setRequestHeader("Authorization", `Bearer ${token}`);
      xhr.setRequestHeader("Content-Type", it.file.type || "application/octet-stream");
      xhr.upload.onprogress = (e) => {
        // The last few percent are the app reading and filing the staged file.
        if (e.lengthComputable) patch(it.key, { progress: Math.round((e.loaded / e.total) * 95) });
      };
      xhr.onload = () => resolve(xhr.status >= 200 && xhr.status < 300 ? path : null);
      xhr.onerror = () => resolve(null);
      xhr.onabort = () => resolve(null);
      xhr.send(it.file);
    });
  }

  /** Best effort: a staged file the app never got to hear about is removed by the browser that staged it. */
  function unstage(path: string) {
    try {
      void createSupabaseBrowserClient()
        .storage.from(STORAGE_BUCKET)
        .remove([path])
        .catch(() => undefined);
    } catch {
      // Nothing to clean up with.
    }
  }

  async function send(it: Item, replace: boolean): Promise<{ status: number; body: UploadResponse | null }> {
    // A file small enough to go through the app still does when storage will not take it directly.
    const staged = directUpload ? await stage(it) : null;
    if (directUpload && !staged && it.file.size > MAX_UPLOAD_BYTES) {
      return {
        status: 0,
        body: { error: "The file could not be sent to storage. Check the connection, make sure you are still signed in, and try again." },
      };
    }

    const form = new FormData();
    if (staged) {
      form.set("staged_path", staged);
      form.set("file_name", it.file.name);
      form.set("mime_type", it.file.type);
    } else {
      form.set("file", it.file, it.file.name);
    }
    form.set("client_id", clientId);
    form.set("entity_id", it.entityId);
    form.set("doc_type", it.docType);
    if (it.accountId) form.set("account_id", it.accountId);
    if (isPeriod(it.period)) form.set("period", it.period);
    if (replace) form.set("replace", "1");
    if (isRegisterType(it.docType) && it.feedCutoff) form.set("feed_cutoff_date", it.feedCutoff);
    if (it.docType === "card_statement" && it.cardAmounts !== "auto") form.set("card_amounts", it.cardAmounts);
    if (it.docType === "qbo_account_list" && it.markMissingInactive) form.set("mark_missing_inactive", "1");

    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/upload");
      xhr.responseType = "json";
      if (!staged) {
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) patch(it.key, { progress: Math.round((e.loaded / e.total) * 100) });
        };
      }
      xhr.upload.onload = () => patch(it.key, { progress: 100 });
      xhr.onload = () => resolve({ status: xhr.status, body: (xhr.response as UploadResponse | null) ?? null });
      const lost = () => {
        if (staged) unstage(staged);
        resolve({ status: 0, body: null });
      };
      xhr.onerror = lost;
      xhr.onabort = lost;
      xhr.send(form);
    });
  }

  async function upload(it: Item, replace = false) {
    const problem = problemOf(it);
    if (problem) {
      patch(it.key, { phase: "error", message: problem, notes: [] });
      return;
    }
    patch(it.key, { phase: "uploading", progress: 0, message: null, notes: [] });
    const { status, body } = await send(it, replace);
    if (status === 201 && body?.ok && body.outcome) {
      patch(it.key, {
        phase: body.outcome,
        message: body.message ?? null,
        notes: body.notes ?? [],
        job: body.job ?? null,
        documentId: body.document?.id ?? null,
        balancesByHand: body.balances_by_hand === true,
      });
      router.refresh();
      return;
    }
    if (status === 409 && body?.code === "statement_exists") {
      patch(it.key, { phase: "confirm", message: body.error ?? "A statement is already on file for this account and month." });
      return;
    }
    patch(it.key, {
      phase: "error",
      message:
        body?.error ??
        (status === 413
          ? `The upload is larger than ${limit.label}.`
          : status === 0
            ? "The upload did not reach the server. Check the connection and try again."
            : "The upload could not be completed. Check the document list before trying again."),
    });
  }

  async function uploadAll() {
    setBusy(true);
    try {
      // One at a time, in the order shown, so each file's result is settled before the next starts.
      for (const it of items.filter((i) => i.phase === "ready")) await upload(it);
    } finally {
      setBusy(false);
    }
  }

  const ready = items.filter((i) => i.phase === "ready");
  const finished = items.filter((i) => FINISHED.includes(i.phase));
  const client = clients.find((c) => c.id === clientId) ?? null;
  const noEntities = clientEntities.length === 0;

  return (
    <div className="space-y-4 p-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {clients.length > 1 ? (
          <Pick id={`${ids}-client`} label="Client" value={clientId} onChange={changeClient} options={clients.map((c) => ({ value: c.id, label: c.name }))} placeholder="Pick a client" disabled={busy} />
        ) : (
          <div className="min-w-0 space-y-1">
            <div className="text-xs font-medium text-foreground/80">Client</div>
            <div className="flex h-8 items-center truncate text-sm font-medium">{client?.name ?? "No client yet"}</div>
          </div>
        )}
        <Pick id={`${ids}-entity`} label="Entity" value={entityId} onChange={changeEntity} options={entityOptions} placeholder={noEntities ? "No entities yet" : "Pick an entity"} disabled={busy} />
        <div className="min-w-0 space-y-1">
          <Label htmlFor={`${ids}-period`} className="text-xs text-foreground/80">
            Month
          </Label>
          <Input
            id={`${ids}-period`}
            type="month"
            placeholder="YYYY-MM"
            className="num bg-card"
            value={period}
            onChange={(e) => changePeriod(e.target.value)}
            disabled={busy}
            aria-invalid={isPeriod(period) ? undefined : true}
          />
        </div>
      </div>

      <div
        onDragOver={(e) => {
          e.preventDefault();
          if (!dragging) setDragging(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          void addFiles(Array.from(e.dataTransfer.files));
        }}
        className={cn(
          "flex flex-col items-center justify-center rounded-lg border border-dashed px-4 py-7 text-center transition-colors",
          dragging ? "border-ring bg-accent" : "border-input bg-muted/40",
        )}
      >
        <UploadCloud className="mb-2 size-6 text-muted-foreground" aria-hidden />
        <div className="text-sm font-medium">Drop statements, QBO exports and supporting documents here</div>
        <p className="mt-1 max-w-xl text-xs text-muted-foreground">
          Bank and card statements as CSV or PDF, QBO reports as CSV, anything else as it is. Up to {limit.label} each. Files are stored privately and each one
          belongs to exactly one entity.
        </p>
        <input
          ref={input}
          id={`${ids}-files`}
          type="file"
          multiple
          className="sr-only"
          aria-label="Choose files to upload"
          onChange={(e) => {
            void addFiles(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
        <Button type="button" variant="outline" size="sm" className="mt-3 bg-card" onClick={() => input.current?.click()} disabled={noEntities}>
          <FileUp /> Choose files
        </Button>
      </div>

      {!llmReady ? (
        <Callout tone="warn" icon={<Sparkles />} title="PDF statements need the Claude API key">
          ANTHROPIC_API_KEY is not set, so a PDF statement is stored and waits unread. Upload the bank&apos;s CSV download instead, or enter the opening and ending
          balances by hand after the upload. CSV statements and QBO exports are read without Claude.
        </Callout>
      ) : null}

      {items.length > 0 ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs text-muted-foreground">
              {plural(items.length, "file")}
              {ready.length > 0 ? `, ${ready.length} ready to upload. Check the type, entity, account and month of each one first.` : "."}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {finished.length > 0 ? (
                <Button type="button" variant="ghost" size="sm" onClick={() => setItems((list) => list.filter((i) => !FINISHED.includes(i.phase)))} disabled={busy}>
                  Clear finished
                </Button>
              ) : null}
              <Button type="button" size="sm" onClick={() => void uploadAll()} disabled={busy || ready.length === 0}>
                <UploadCloud /> {busy ? "Uploading..." : ready.length > 1 ? `Upload ${ready.length} files` : "Upload"}
              </Button>
            </div>
          </div>

          <ul className="space-y-3">
            {items.map((it) => {
              const editable = it.phase === "ready" || it.phase === "error";
              const entity = entityById.get(it.entityId);
              const account = accountById.get(it.accountId);
              const tone = PHASE[it.phase].tone;
              const kind = fileKind(it.file.name, it.file.type);
              const excluded = Boolean(entity?.excluded || (account?.excluded && needsAccount(it.docType)));
              return (
                <li key={it.key} className="rounded-lg border border-border bg-card p-3" data-upload-phase={it.phase} data-file-name={it.file.name}>
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex min-w-0 items-start gap-2">
                      <FileText className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium" title={it.file.name}>
                          {it.file.name}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          <span className="num">{formatSize(it.file.size)}</span>
                          {editable ? `. ${it.reason}` : ""}
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Pill tone={tone} dot>
                        {it.phase === "uploading" ? (it.progress < 100 ? `Uploading ${it.progress}%` : "Reading") : PHASE[it.phase].label}
                      </Pill>
                      {it.phase !== "uploading" ? (
                        <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove ${it.file.name} from the list`} onClick={() => setItems((list) => list.filter((i) => i.key !== it.key))}>
                          <Trash2 />
                        </Button>
                      ) : null}
                    </div>
                  </div>

                  {editable ? (
                    <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
                      <Pick
                        id={`${ids}-${it.key}-type`}
                        label="Document type"
                        value={it.docType}
                        onChange={(v) =>
                          patch(it.key, (cur) => {
                            const docType = v as DocType;
                            const place = needsAccount(docType) && !cur.accountId ? guess(cur.hints, clientId, cur.entityId) : { entityId: cur.entityId, accountId: needsAccount(docType) ? cur.accountId : "", matched: cur.matched };
                            return { ...place, docType: typeFor(docType, place.accountId), phase: "ready", message: null };
                          })
                        }
                        options={typeOptions}
                        placeholder="Pick a type"
                      />
                      <Pick
                        id={`${ids}-${it.key}-entity`}
                        label="Entity"
                        value={it.entityId}
                        onChange={(v) =>
                          patch(it.key, (cur) => {
                            const place = needsAccount(cur.docType) ? guess(cur.hints, clientId, v) : { entityId: v, accountId: "", matched: false };
                            // The choice is the uploader's: keep the entity picked even when the last 4 points elsewhere.
                            const accountId = place.entityId === v ? place.accountId : "";
                            return { entityId: v, accountId, matched: false, docType: typeFor(cur.docType, accountId), phase: "ready", message: null };
                          })
                        }
                        options={entityOptions}
                        placeholder="Pick an entity"
                        invalid={!it.entityId}
                      />
                      {needsAccount(it.docType) ? (
                        <Pick
                          id={`${ids}-${it.key}-account`}
                          label="Account"
                          value={it.accountId}
                          onChange={(v) => patch(it.key, (cur) => ({ accountId: v, matched: false, docType: typeFor(cur.docType, v), phase: "ready", message: null }))}
                          options={accountOptions(it.entityId)}
                          placeholder={accountOptions(it.entityId).length === 0 ? "No accounts for this entity" : "Pick the account"}
                          invalid={!it.accountId}
                        />
                      ) : null}
                      {needsPeriod(it.docType) ? (
                        <div className="min-w-0 space-y-1">
                          <Label htmlFor={`${ids}-${it.key}-period`} className="text-xs text-foreground/80">
                            Month
                          </Label>
                          <Input
                            id={`${ids}-${it.key}-period`}
                            type="month"
                            placeholder="YYYY-MM"
                            className="num bg-card"
                            value={it.period}
                            onChange={(e) => patch(it.key, { period: e.target.value, periodFromName: false, phase: "ready", message: null })}
                            aria-invalid={isPeriod(it.period) ? undefined : true}
                          />
                        </div>
                      ) : null}

                      {isRegisterType(it.docType) ? (
                        <div className="min-w-0 space-y-1 sm:col-span-2 xl:col-span-4">
                          <Label htmlFor={`${ids}-${it.key}-cutoff`} className="text-xs text-foreground/80">
                            Feed cutoff date
                          </Label>
                          <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
                            <Input
                              id={`${ids}-${it.key}-cutoff`}
                              type="date"
                              className="num bg-card sm:w-44"
                              value={it.feedCutoff}
                              onChange={(e) => patch(it.key, { feedCutoff: e.target.value, phase: "ready", message: null })}
                            />
                            <p className="text-xs text-muted-foreground">{FEED_CUTOFF_HELP} Leave it blank to use the latest date in the export.</p>
                          </div>
                        </div>
                      ) : null}
                      {it.docType === "card_statement" && kind === "csv" ? (
                        <Pick
                          id={`${ids}-${it.key}-signs`}
                          label="Amounts in the file"
                          value={it.cardAmounts}
                          onChange={(v) => patch(it.key, { cardAmounts: v as CardAmounts, phase: "ready", message: null })}
                          options={[
                            { value: "auto", label: "Work it out from the file" },
                            { value: "purchases_positive", label: "Purchases are positive" },
                            { value: "purchases_negative", label: "Purchases are negative" },
                          ]}
                          placeholder="Work it out from the file"
                          className="sm:col-span-2"
                        />
                      ) : null}
                      {it.docType === "qbo_account_list" ? (
                        <div className="flex items-start gap-2 sm:col-span-2 xl:col-span-4">
                          <Checkbox
                            id={`${ids}-${it.key}-inactive`}
                            checked={it.markMissingInactive}
                            onCheckedChange={(v) => patch(it.key, { markMissingInactive: v === true, phase: "ready", message: null })}
                            className="mt-0.5"
                          />
                          <Label htmlFor={`${ids}-${it.key}-inactive`} className="text-xs leading-snug font-normal text-foreground/80">
                            Mark accounts that are on file but missing from this list as inactive. Accounts are never deleted.
                          </Label>
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    <div className="mt-2 text-xs text-muted-foreground">
                      {DOC_TYPE_LABEL[it.docType]}
                      {entity ? `, ${entity.shortName}` : ""}
                      {account && needsAccount(it.docType) ? ` ${account.name} ...${account.mask}` : ""}
                      {needsPeriod(it.docType) && isPeriod(it.period) ? `, ${periodLabel(it.period)}` : ""}
                    </div>
                  )}

                  {editable ? (
                    <div className="mt-2 space-y-1 text-xs text-muted-foreground">
                      {it.matched && account ? <p>Matched to the account ending {account.mask} from the last 4 in the file. Change it if that is not right.</p> : null}
                      {it.periodFromName && isPeriod(it.period) ? <p>Month {periodLabel(it.period)} was read from the file name. Change it if that is not right.</p> : null}
                      {excluded ? <p className="text-warn">This {entity?.excluded ? "entity" : "account"} is excluded from the close. The file will be stored and nothing will be read from it.</p> : null}
                      {kind === "pdf" && isStatementType(it.docType) && !llmReady && !excluded ? <p className="text-warn">Without the Claude API key this PDF will be stored and wait unread.</p> : null}
                      {isQboType(it.docType) && kind !== "csv" ? <p className="text-bad">QBO exports are read from CSV. In QBO, open the report, choose Export, then Export to CSV.</p> : null}
                    </div>
                  ) : null}

                  {it.phase === "uploading" ? <Progress value={it.progress} aria-label={`Upload progress for ${it.file.name}`} className="mt-3 h-1.5" /> : null}

                  {it.message ? (
                    <div
                      role={it.phase === "error" ? "alert" : "status"}
                      className={cn(
                        "mt-3 flex items-start gap-2 rounded-md border px-2.5 py-2 text-xs",
                        tone === "ok" && "border-ok-line bg-ok-soft",
                        tone === "warn" && "border-warn-line bg-warn-soft",
                        tone === "bad" && "border-bad-line bg-bad-soft",
                        tone === "ai" && "border-ai-line bg-ai-soft",
                        tone === "idle" && "border-idle-line bg-idle-soft",
                      )}
                    >
                      {tone === "ok" ? <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-ok" /> : <CircleAlert className={cn("mt-0.5 size-3.5 shrink-0", tone === "bad" ? "text-bad" : tone === "warn" ? "text-warn" : "text-muted-foreground")} />}
                      <div className="min-w-0 space-y-1 text-foreground/90">
                        <p>{it.message}</p>
                        {it.notes.length > 0 ? (
                          <ul className="list-disc space-y-0.5 pl-4 text-foreground/80">
                            {it.notes.map((n, i) => (
                              <li key={i}>{n}</li>
                            ))}
                          </ul>
                        ) : null}
                      </div>
                    </div>
                  ) : null}

                  {it.phase === "queued" && it.job ? (
                    <JobProgress
                      className="mt-3"
                      initial={it.job}
                      autoStart
                      onSettled={(job, doc) =>
                        patch(it.key, {
                          job,
                          phase: job.status === "failed" ? "queued" : doc?.parse_status === "needs_review" ? "needs_review" : "parsed",
                          message: job.status === "failed" ? null : doc?.parse_status === "needs_review" ? "Claude read the statement. Some items need to be checked: see the notes in the document list." : "Claude read the statement.",
                          notes: [],
                        })
                      }
                    />
                  ) : null}

                  <div className="mt-3 flex flex-wrap items-center gap-2 empty:hidden">
                    {it.phase === "ready" ? (
                      <Button type="button" size="sm" variant="outline" className="bg-card" onClick={() => void upload(it)} disabled={busy}>
                        Upload this file
                      </Button>
                    ) : null}
                    {it.phase === "error" ? (
                      <Button type="button" size="sm" variant="outline" className="bg-card" onClick={() => void upload(it)} disabled={busy}>
                        Try again
                      </Button>
                    ) : null}
                    {it.phase === "confirm" ? (
                      <>
                        <Button type="button" size="sm" onClick={() => void upload(it, true)} disabled={busy}>
                          Replace the statement on file
                        </Button>
                        <Button type="button" size="sm" variant="outline" className="bg-card" onClick={() => setItems((list) => list.filter((i) => i.key !== it.key))} disabled={busy}>
                          Keep the one on file
                        </Button>
                      </>
                    ) : null}
                    {it.phase === "pending" && it.balancesByHand && it.documentId && account && isStatementType(it.docType) && isPeriod(it.period) ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="bg-card"
                        onClick={() =>
                          setBalances({
                            documentId: it.documentId!,
                            fileName: it.file.name,
                            label: `${entity?.shortName ?? ""} ${account.name} ...${account.mask}, ${periodLabel(it.period)}`.trim(),
                            isCard: account.type === "credit_card",
                            defaultEndDate: statementCloseDate(it.period, account.closeDay),
                          })
                        }
                      >
                        Enter balances by hand
                      </Button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      <BalancesDialog
        target={balances}
        onClose={() => setBalances(null)}
        onSaved={(documentId) =>
          setItems((list) =>
            list.map((it) => (it.documentId === documentId ? { ...it, phase: "needs_review", message: "Balances saved. With no statement lines on file the tie-out cannot run until the bank's CSV is uploaded.", notes: [] } : it)),
          )
        }
      />
    </div>
  );
}
