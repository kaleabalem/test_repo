/**
 * View models for the Document Vault page. Pure: the page loads rows and this
 * turns them into what the table and the checklist show, so the wording and the
 * rules can be unit tested without a store.
 */

import type { Account, AccountPeriod, DocType, DocumentRow, Entity, ID, ISODate, Job, ParseStatus, Period } from "@/lib/db/types";
import { formatDate, formatTimestamp, periodLabel, plural, statementCloseDate } from "@/lib/format";
import { DOC_TYPE_SHORT, fileKind, isQboType, isRegisterType, isReportType, isStatementType, isSupportingType } from "@/lib/ingest/doc-types";

export type VaultTone = "ok" | "warn" | "bad" | "ai" | "idle";

// ---------------------------------------------------------------- filters

export const TYPE_GROUPS = ["statements", "qbo", "supporting"] as const;
export type TypeGroup = (typeof TYPE_GROUPS)[number];
/** "all", a group of types, or one document type. */
export type TypeFilter = "all" | TypeGroup | DocType;

export const TYPE_GROUP_LABEL: Record<TypeGroup, string> = {
  statements: "Statements",
  qbo: "QBO exports",
  supporting: "Supporting documents",
};

export function matchesType(docType: DocType, filter: TypeFilter): boolean {
  if (filter === "all") return true;
  if (filter === "statements") return isStatementType(docType);
  if (filter === "qbo") return isQboType(docType);
  if (filter === "supporting") return isSupportingType(docType);
  return docType === filter;
}

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
export const isPeriod = (value: string | null | undefined): value is Period => typeof value === "string" && PERIOD_RE.test(value);

// ---------------------------------------------------------------- documents

export const STATUS_VIEW: Record<ParseStatus, { label: string; tone: VaultTone; title: string }> = {
  parsed: { label: "Parsed", tone: "ok", title: "The file was read and its figures are on file." },
  needs_review: { label: "Needs review", tone: "warn", title: "The file was read, but something in it needs to be checked against the source." },
  failed: { label: "Failed", tone: "bad", title: "The file could not be read." },
  pending: { label: "Pending", tone: "idle", title: "The file is stored and has not been read yet." },
  parsing: { label: "Claude reading", tone: "ai", title: "Claude is reading this PDF page by page." },
  not_applicable: { label: "Stored", tone: "idle", title: "Kept as a supporting file. Nothing is read from it." },
};

export interface JobView {
  id: ID;
  status: Job["status"];
  done: number;
  total: number;
  attempts: number;
  error: string | null;
}

export interface DocSummary {
  /** "34 lines", "18 rows", "36 accounts". */
  count: string | null;
  /** How the figures were read: "Bank CSV", "Claude", "Entered by hand". */
  parser: string | null;
  opening_cents: number | null;
  ending_cents: number | null;
  /** "Ending" for a statement, "QBO balance" for a register export. */
  endingLabel: string;
  /** "Statement ending Nov 30, 2026" or "As of Nov 30, 2026". */
  asOf: string | null;
  foot: { tone: VaultTone; label: string; variance_cents: number | null } | null;
  /** One more fact: the feed cutoff of a register, or what Claude read from a supporting document. */
  extra: string | null;
}

export interface DocView {
  id: ID;
  fileName: string;
  docType: DocType;
  typeLabel: string;
  entityId: ID;
  entityName: string;
  entityExcluded: boolean;
  accountName: string | null;
  /** Last four only. */
  accountMask: string | null;
  period: Period | null;
  periodText: string;
  sizeText: string;
  uploadedBy: string;
  uploadedAt: string;
  /** "Dec 10, 2026, 8:30 AM EST" in the practice's timezone. */
  uploadedText: string;
  status: ParseStatus;
  /** A later upload replaced the rows read from this file. The file itself is kept. */
  superseded: boolean;
  /** An unread statement file kept next to the statement on file for its account and month. Nothing is read from it. */
  aside: boolean;
  error: string | null;
  summary: DocSummary;
  notes: { where: string; note: string }[];
  job: JobView | null;
  can: { balances: boolean; extract: boolean; review: boolean };
  /** What the manual balances form needs. Null when balances cannot be entered. */
  balances: { isCard: boolean; defaultEndDate: ISODate; label: string } | null;
}

export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const apKey = (accountId: ID, period: Period) => `${accountId}:${period}`;
const isRead = (status: ParseStatus) => status === "parsed" || status === "needs_review";

function parserLabel(doc: DocumentRow): string | null {
  const parser = doc.parse_summary?.parser;
  if (parser === "claude") return "Claude";
  if (parser === "manual") return "Entered by hand";
  if (parser === "csv") return isStatementType(doc.doc_type) ? "Bank CSV" : "QBO CSV";
  return null;
}

function summarize(doc: DocumentRow, ap: AccountPeriod | null, superseded: boolean): DocSummary {
  const s = doc.parse_summary;
  const out: DocSummary = {
    count: null,
    parser: parserLabel(doc),
    opening_cents: null,
    ending_cents: null,
    endingLabel: "Ending",
    asOf: null,
    foot: null,
    extra: null,
  };
  if (!s) return out;

  if (isStatementType(doc.doc_type)) {
    if (typeof s.line_count === "number") out.count = plural(s.line_count, "line");
    out.opening_cents = s.opening_balance_cents ?? null;
    out.ending_cents = s.ending_balance_cents ?? null;
    if (s.statement_end_date) out.asOf = `Statement ending ${formatDate(s.statement_end_date, { year: true })}`;
    if (s.balances_foot === true) out.foot = { tone: "ok", label: "Foots", variance_cents: 0 };
    else if (s.balances_foot === false) out.foot = { tone: "bad", label: "Does not foot", variance_cents: s.foot_variance_cents ?? null };
    else if (isRead(doc.parse_status)) out.foot = { tone: "idle", label: "Not footed", variance_cents: null };
    return out;
  }

  if (isRegisterType(doc.doc_type)) {
    if (typeof s.line_count === "number") out.count = plural(s.line_count, "row");
    out.endingLabel = "QBO balance";
    out.ending_cents = s.ending_balance_cents ?? null;
    if (s.ending_balance_cents !== null && s.ending_balance_cents !== undefined && s.statement_end_date) {
      out.asOf = `As of ${formatDate(s.statement_end_date, { year: true })}`;
    }
    if (!superseded && ap?.feed_cutoff_date) out.extra = `Register complete through ${formatDate(ap.feed_cutoff_date, { year: true })}`;
    return out;
  }

  if (isReportType(doc.doc_type)) {
    if (typeof s.line_count === "number") out.count = plural(s.line_count, "line");
    return out;
  }
  if (doc.doc_type === "qbo_account_list") {
    if (typeof s.line_count === "number") out.count = plural(s.line_count, "account");
    return out;
  }

  if (s.facts) {
    const f = s.facts;
    const bits = [f.kind, f.party, f.doc_date ? formatDate(f.doc_date, { year: true }) : null].filter(Boolean);
    out.extra = f.summary || bits.join(", ") || null;
    out.ending_cents = f.total_cents;
    out.endingLabel = "Total";
  }
  return out;
}

export interface DocViewInput {
  documents: DocumentRow[];
  /** Every document of the entities in view, any month: needed to tell which upload is the current one. */
  allDocuments: DocumentRow[];
  entityById: Map<ID, Entity>;
  accountById: Map<ID, Account>;
  accountPeriods: AccountPeriod[];
  jobs: Job[];
  llmReady: boolean;
  timezone?: string;
}

/** Ids of register and report documents whose rows a later upload replaced. */
function supersededExports(all: DocumentRow[]): Set<ID> {
  const latest = new Map<string, DocumentRow>();
  const key = (d: DocumentRow) => `${d.entity_id}|${d.account_id ?? ""}|${d.period ?? ""}|${d.doc_type}`;
  const candidates = all.filter((d) => (isRegisterType(d.doc_type) || isReportType(d.doc_type)) && isRead(d.parse_status));
  for (const d of candidates) {
    const cur = latest.get(key(d));
    if (!cur || d.uploaded_at > cur.uploaded_at) latest.set(key(d), d);
  }
  return new Set(candidates.filter((d) => latest.get(key(d))?.id !== d.id).map((d) => d.id));
}

export function buildDocViews(input: DocViewInput): DocView[] {
  const apByKey = new Map(input.accountPeriods.map((ap) => [apKey(ap.account_id, ap.period), ap]));
  const replacedExports = supersededExports(input.allDocuments);
  // The newest job per document that is still open or has failed.
  const jobByDoc = new Map<ID, Job>();
  for (const j of input.jobs) {
    if (j.kind !== "parse_document" || !j.document_id || j.status === "done") continue;
    const cur = jobByDoc.get(j.document_id);
    if (!cur || j.updated_at > cur.updated_at) jobByDoc.set(j.document_id, j);
  }

  return input.documents.map((doc) => {
    const entity = input.entityById.get(doc.entity_id) ?? null;
    const account = doc.account_id ? (input.accountById.get(doc.account_id) ?? null) : null;
    const ap = doc.account_id && doc.period ? (apByKey.get(apKey(doc.account_id, doc.period)) ?? null) : null;
    const statement = isStatementType(doc.doc_type);
    const excluded = Boolean(entity?.is_excluded || account?.is_excluded);
    const otherStatementOnFile = Boolean(statement && ap?.statement_document_id && ap.statement_document_id !== doc.id);
    const superseded = statement ? isRead(doc.parse_status) && otherStatementOnFile : replacedExports.has(doc.id);
    const rawJob = jobByDoc.get(doc.id) ?? null;
    const job: JobView | null = rawJob
      ? { id: rawJob.id, status: rawJob.status, done: rawJob.done, total: rawJob.total, attempts: rawJob.attempts, error: rawJob.error }
      : null;
    const jobOpen = job !== null && (job.status === "queued" || job.status === "running");
    const pdf = fileKind(doc.file_name, doc.mime_type) === "pdf";
    const foots = doc.parse_summary?.balances_foot === true;
    const verified = ap?.recon_status === "verified";

    const canBalances =
      statement &&
      Boolean(account && doc.period) &&
      !excluded &&
      !jobOpen &&
      !verified &&
      !otherStatementOnFile &&
      !foots &&
      (doc.parse_status === "pending" || doc.parse_status === "failed" || doc.parse_status === "needs_review");
    const canExtract =
      input.llmReady &&
      pdf &&
      !excluded &&
      !job &&
      (statement
        ? Boolean(account && doc.period) && !otherStatementOnFile && !verified && (doc.parse_status === "pending" || doc.parse_status === "failed")
        : isSupportingType(doc.doc_type) && !doc.parse_summary?.facts && doc.parse_status !== "parsing");
    const canReview = doc.parse_status === "needs_review" && !superseded && (!statement || foots);
    const aside = otherStatementOnFile && !job && (doc.parse_status === "pending" || doc.parse_status === "failed");

    return {
      id: doc.id,
      fileName: doc.file_name,
      docType: doc.doc_type,
      typeLabel: DOC_TYPE_SHORT[doc.doc_type] ?? doc.doc_type,
      entityId: doc.entity_id,
      entityName: entity?.short_name ?? "Unknown entity",
      entityExcluded: Boolean(entity?.is_excluded),
      accountName: account?.name ?? null,
      accountMask: account?.account_mask ?? null,
      period: doc.period,
      periodText: doc.period ? periodLabel(doc.period) : "Any month",
      sizeText: formatSize(doc.size_bytes),
      uploadedBy: doc.uploaded_by,
      uploadedAt: doc.uploaded_at,
      uploadedText: formatTimestamp(doc.uploaded_at, input.timezone),
      status: doc.parse_status,
      superseded,
      aside,
      error: doc.parse_error,
      summary: summarize(doc, ap, superseded),
      notes: (doc.parse_summary?.ambiguities ?? []).map((a) => ({ where: a.line_no === null ? "File" : `Line ${a.line_no}`, note: a.note })),
      job,
      can: { balances: canBalances, extract: canExtract, review: canReview },
      balances:
        canBalances && account && doc.period
          ? {
              isCard: account.account_type === "credit_card",
              defaultEndDate: doc.parse_summary?.statement_end_date ?? ap?.statement_end_date ?? statementCloseDate(doc.period, account.statement_close_day),
              label: `${entity?.short_name ?? ""} ${account.name} ...${account.account_mask.slice(-4)}, ${periodLabel(doc.period)}`.trim(),
            }
          : null,
    };
  });
}

/**
 * Files that still ask something of the CPA. A file whose rows a later upload
 * replaced, or that is kept next to the statement on file, asks nothing.
 */
export function attention(views: DocView[]): { needReview: number; unread: number } {
  const live = views.filter((v) => !v.superseded && !v.aside);
  return {
    needReview: live.filter((v) => v.status === "needs_review").length,
    unread: live.filter((v) => v.status === "pending" || v.status === "parsing" || v.status === "failed").length,
  };
}

// ---------------------------------------------------------------- what is still missing

export interface ChecklistItem {
  state: "on_file" | "review" | "waiting" | "missing" | "not_due";
  tone: VaultTone;
  label: string;
  detail: string | null;
}

export interface ChecklistRow {
  accountId: ID;
  entityId: ID;
  entityName: string;
  accountName: string;
  accountMask: string;
  statement: ChecklistItem;
  register: ChecklistItem;
}

export interface Checklist {
  rows: ChecklistRow[];
  /** Files that are due and not in the vault. */
  missing: number;
  /** Files in the vault that still need attention before they count. */
  attention: number;
}

export interface ChecklistInput {
  /** Included accounts only: active, not excluded, of entities that are not excluded. */
  accounts: Account[];
  entityById: Map<ID, Entity>;
  accountPeriods: AccountPeriod[];
  /** Documents of the entities in scope for this period. */
  documents: DocumentRow[];
  period: Period;
  today: ISODate;
}

const newest = (docs: DocumentRow[]) => [...docs].sort((a, b) => (a.uploaded_at < b.uploaded_at ? 1 : -1))[0] ?? null;

export function buildChecklist(input: ChecklistInput): Checklist {
  const { period, today } = input;
  const apByAccount = new Map(input.accountPeriods.filter((ap) => ap.period === period).map((ap) => [ap.account_id, ap]));
  const docsById = new Map(input.documents.map((d) => [d.id, d]));
  const docsOf = (accountId: ID, test: (t: DocType) => boolean) => input.documents.filter((d) => d.account_id === accountId && d.period === period && test(d.doc_type));

  const rows = input.accounts.map((account): ChecklistRow => {
    const entity = input.entityById.get(account.entity_id);
    const ap = apByAccount.get(account.id) ?? null;
    const closeDate = statementCloseDate(period, account.statement_close_day);
    const closed = closeDate <= today;
    const notDue: ChecklistItem = { state: "not_due", tone: "idle", label: "Statement not due", detail: `The statement closes ${formatDate(closeDate, { year: true })}.` };

    // ---- statement
    let statement: ChecklistItem;
    const onFile = ap?.statement_document_id ? (docsById.get(ap.statement_document_id) ?? null) : null;
    const unread = newest(docsOf(account.id, isStatementType).filter((d) => d.parse_status === "pending" || d.parse_status === "parsing" || d.parse_status === "failed"));
    if (ap && (ap.statement_document_id !== null || ap.ending_balance_cents !== null)) {
      if (onFile?.parse_status === "needs_review") {
        statement = { state: "review", tone: "warn", label: "Statement needs review", detail: onFile.file_name };
      } else if (onFile) {
        statement = { state: "on_file", tone: "ok", label: "Statement on file", detail: onFile.file_name };
      } else {
        statement = { state: "on_file", tone: "ok", label: "Balances on file", detail: "No statement file in the vault for this month." };
      }
    } else if (unread) {
      statement =
        unread.parse_status === "parsing"
          ? { state: "waiting", tone: "ai", label: "Statement being read", detail: unread.file_name }
          : unread.parse_status === "failed"
            ? { state: "waiting", tone: "bad", label: "Statement could not be read", detail: unread.file_name }
            : { state: "waiting", tone: "warn", label: "Statement stored, not read", detail: unread.file_name };
    } else if (closed) {
      statement = { state: "missing", tone: "bad", label: "Statement missing", detail: `Closed ${formatDate(closeDate, { year: true })}.` };
    } else {
      statement = notDue;
    }

    // ---- QBO register export
    let register: ChecklistItem;
    const exportDoc = newest(docsOf(account.id, isRegisterType).filter((d) => isRead(d.parse_status)));
    if (exportDoc) {
      register =
        exportDoc.parse_status === "needs_review"
          ? { state: "review", tone: "warn", label: "QBO export needs review", detail: exportDoc.file_name }
          : { state: "on_file", tone: "ok", label: "QBO export on file", detail: exportDoc.file_name };
    } else if (ap && ap.qbo_balance_cents !== null) {
      register = { state: "on_file", tone: "ok", label: "QBO balance on file", detail: "No register export in the vault for this month." };
    } else if (closed) {
      register = { state: "missing", tone: "bad", label: "QBO export missing", detail: "Upload Transaction Detail by Account for this register." };
    } else {
      register = { state: "not_due", tone: "idle", label: "QBO export not due", detail: `Export the register after the statement closes on ${formatDate(closeDate, { year: true })}.` };
    }

    return {
      accountId: account.id,
      entityId: account.entity_id,
      entityName: entity?.short_name ?? "Unknown entity",
      accountName: account.name,
      accountMask: account.account_mask,
      statement,
      register,
    };
  });

  rows.sort((a, b) => a.entityName.localeCompare(b.entityName) || a.accountName.localeCompare(b.accountName));
  const items = rows.flatMap((r) => [r.statement, r.register]);
  return {
    rows,
    missing: items.filter((i) => i.state === "missing").length,
    attention: items.filter((i) => i.state === "review" || i.state === "waiting").length,
  };
}
