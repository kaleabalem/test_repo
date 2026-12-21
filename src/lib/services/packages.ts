import "server-only";

import type { SessionUser } from "@/lib/auth";
import { audit } from "@/lib/audit";
import type { Store } from "@/lib/db";
import type {
  Account,
  AccountPeriod,
  AuditLog,
  Client,
  ClosePeriod,
  CloseStatus,
  EmailLog,
  Entity,
  FinancialPackage,
  HoldItem,
  ID,
  ISODate,
  OpenQuestion,
  PackageSections,
  Period,
  ReportLine,
} from "@/lib/db/types";
import { emailProviderLabel, invalidRecipients, parseRecipients, sendApprovedEmail } from "@/lib/email";
import { rollupStatus } from "@/lib/engine/close";
import { rulesCommentary, type CommentaryInput, type Figure } from "@/lib/engine/commentary";
import {
  buildBalanceSheet,
  buildCashSummary,
  buildCombined,
  buildPnl,
  buildProjectPnl,
  buildReadiness,
  buildTrend,
  clientOpenItems,
  combinedLines,
  commentaryInputFor,
  composePackageBody,
  packageFigures,
  packageFileName,
  packageSubject,
  PACKAGE_SECTIONS,
  preliminaryNotice,
  sendBlockers,
  type BalanceSheet,
  type CashSummary,
  type CombinedView,
  type EntityReport,
  type PackageSectionKey,
  type Pnl,
  type ProjectPnl,
  type Readiness,
  type TrendPoint,
} from "@/lib/engine/reports";
import { addMonths, noEmDash, periodLabel, plural, todayISO } from "@/lib/format";
import { llmAvailable } from "@/lib/llm/client";
import { draftCommentary } from "@/lib/llm/commentary";
import { renderPackagePdf, type PackagePdfData } from "@/lib/pdf/package";

import { ensureClosePeriod, refreshCloseStatus } from "./close";

/**
 * Monthly financial packages: one per client, entity (or Combined View) and
 * month. Every figure comes from `report_lines` through `src/lib/engine/reports`.
 * Nothing here writes an accounting number.
 *
 * A package is emailed only by `sendPackage`, which runs only from an explicit
 * approval click, and only through `sendApprovedEmail`. There are two sends:
 *
 *   final        Every included account is reconciled to $0.00. Marks the
 *                package sent, locks it and stamps the close.
 *   preliminary  An included account is not reconciled. Emails the PDF marked
 *                preliminary and changes nothing else: the package stays an
 *                editable draft and the close stays open.
 */

/** A business rule said no. Expected, so the UI shows the message as written. */
export class PackageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PackageError";
  }
}

export const MAX_BULLETS = 5;
const MAX_BULLET_CHARS = 600;
const PDF_MIME = "application/pdf";

// ---------------------------------------------------------------- view model

export interface PackageEntityRef {
  id: ID;
  name: string;
  short_name: string;
}

export interface PackageCloseState {
  entity_id: ID;
  short_name: string;
  status: CloseStatus;
  package_sent_at: string | null;
}

/** One preliminary send of a package, read back from the audit log. */
export interface PreliminarySend {
  email_log_id: ID | null;
  sent_at: string;
  to: string[];
  cc: string[];
  attachment: string;
  /** "simulated" when no email provider is configured and nothing left the app. */
  status: "sent" | "simulated";
  unreconciled_accounts: number;
  approved_by: string;
  /** True when the PDF that went out was kept and can be downloaded again. */
  stored_copy: boolean;
}

/** Everything the builder, the preview and the PDF need for one package. Plain data, safe to pass to a client component. */
export interface PackageData {
  pkg: FinancialPackage;
  client: { id: ID; name: string };
  /** True for a Combined View: the only place intercompany lines are eliminated. */
  combined: boolean;
  /** The entities this package covers: one, or every included entity of the client for a Combined View. */
  entities: PackageEntityRef[];
  /** Entities of the client flagged excluded. Shown, never part of a package. */
  excludedEntities: string[];
  /** The entity's legal name, or the client's name for a Combined View. */
  title: string;
  shortName: string;
  period: Period;
  practiceName: string;
  timezone: string;
  basis: "cash" | "accrual" | null;
  pnl: Pnl;
  priorPnl: Pnl | null;
  balanceSheet: BalanceSheet;
  projectPnl: ProjectPnl;
  cash: CashSummary;
  combinedView: CombinedView | null;
  trend: TrendPoint[];
  readiness: Readiness;
  commentaryInput: CommentaryInput;
  /** Every dollar figure in the package. Commentary bullets are checked against this list. */
  figures: Figure[];
  /** Which sections have something to print. A section without data says so and prints no zeros. */
  sectionHasData: Record<PackageSectionKey, boolean>;
  /** Client questions already sent to the client and still open for these entities: how many and the dollars they cover. */
  openItems: { count: number; total_cents: number };
  /** Client questions drafted and not yet sent. Never in the package. The builder says how many were left out. */
  draftedQuestions: number;
  /** A draft with an included account not reconciled right now. A sent package is final and never preliminary. */
  preliminary: boolean;
  /** Included accounts not reconciled now. Zero for a sent package. */
  unreconciledCount: number;
  preliminaryNote: string | null;
  /** Preliminary sends of this package, newest first. They leave the package a draft and the close open. */
  preliminarySends: PreliminarySend[];
  /** The attachment's file name: as it will be sent, or as it was sent. */
  fileName: string;
  /** The date printed as "Prepared": today for a draft, the send date for a sent package. */
  preparedOn: ISODate;
  close: PackageCloseState[];
  /** Names of the uploaded reports the figures were read from. */
  sources: { pnl: string[]; balance_sheet: string[] };
  emailLog: EmailLog | null;
  providerLabel: string;
  claudeConfigured: boolean;
}

async function practiceSettings(store: Store): Promise<{ practiceName: string; timezone: string }> {
  const [row] = await store.list("app_settings", { limit: 1 });
  return { practiceName: row?.practice_name?.trim() || "ZEMA Finance", timezone: row?.timezone || "America/New_York" };
}

/** First account type on file for a name. In a Combined View the entities' charts are read together. */
function coaTypes(rows: { name: string; account_type: string }[]): { name: string; account_type: string }[] {
  const seen = new Map<string, { name: string; account_type: string }>();
  for (const r of rows) if (!seen.has(r.name.toLowerCase())) seen.set(r.name.toLowerCase(), { name: r.name, account_type: r.account_type });
  return [...seen.values()];
}

function scopeEntitiesOf(pkg: Pick<FinancialPackage, "entity_id" | "scope">, all: Entity[]): { combined: boolean; entities: Entity[] } {
  const combined = pkg.scope === "combined" || pkg.entity_id === null;
  if (combined) return { combined, entities: all.filter((e) => !e.is_excluded) };
  const entity = all.find((e) => e.id === pkg.entity_id);
  if (!entity) throw new PackageError("This package's entity no longer exists.");
  return { combined, entities: [entity] };
}

interface Reports {
  pnl: Pnl;
  priorPnl: Pnl | null;
  balanceSheet: BalanceSheet;
  projectPnl: ProjectPnl;
  cash: CashSummary;
  combinedView: CombinedView | null;
  trend: TrendPoint[];
  readiness: Readiness;
  commentaryInput: CommentaryInput;
  current: ReportLine[];
}

/**
 * Build the statements for one package from report lines. For a single entity
 * the lines are used as they are, intercompany lines included. For a Combined
 * View the intercompany lines are eliminated, and the single-column statements
 * (used for the commentary, the cash summary and the chart) are built from the
 * lines that remain, so they agree with the Combined column.
 */
function buildReports(args: {
  combined: boolean;
  name: string;
  period: Period;
  entities: Entity[];
  excluded: Entity[];
  lines: ReportLine[];
  coa: { name: string; account_type: string }[];
  accounts: Account[];
  accountPeriods: AccountPeriod[];
  questions: OpenQuestion[];
  holds: HoldItem[];
}): Reports {
  const { combined, period, entities } = args;
  const priorPeriod = addMonths(period, -1);
  const mine = (p: Period) => args.lines.filter((l) => l.period === p);
  const reportsFor = (p: Period): EntityReport[] => [
    ...entities.map((entity) => ({ entity, lines: mine(p).filter((l) => l.entity_id === entity.id) })),
    // Named so the reader knows what is not in the view. Their lines are never loaded.
    ...args.excluded.map((entity) => ({ entity, lines: [] })),
  ];

  const current = combined ? combinedLines(reportsFor(period)) : mine(period);
  const prior = combined ? combinedLines(reportsFor(priorPeriod)) : mine(priorPeriod);
  const history = combined ? args.lines.filter((l) => !l.is_intercompany) : args.lines;

  const pnl = buildPnl(current);
  const priorPnlBuilt = buildPnl(prior);
  const priorPnl = priorPnlBuilt.has_data ? priorPnlBuilt : null;
  const balanceSheet = buildBalanceSheet(current);
  const cash = buildCashSummary(current, prior, coaTypes(args.coa));
  const shortOf = new Map(entities.map((e) => [e.id, e.short_name]));
  const readiness = buildReadiness({
    period,
    // In a Combined View the account label carries its entity, so the list reads unambiguously.
    accounts: combined ? args.accounts.map((a) => ({ ...a, name: `${shortOf.get(a.entity_id) ?? ""} ${a.name}`.trim() })) : args.accounts,
    accountPeriods: args.accountPeriods,
    questions: args.questions,
    holds: args.holds,
    reportLines: mine(period),
  });

  return {
    pnl,
    priorPnl,
    balanceSheet,
    projectPnl: buildProjectPnl(current),
    cash,
    combinedView: combined ? buildCombined(reportsFor(period)) : null,
    trend: buildTrend(history, period),
    readiness,
    commentaryInput: commentaryInputFor({
      entityName: args.name,
      period,
      pnl,
      priorPnl,
      cash,
      // Only questions the client has received. A drafted question is not theirs to answer yet.
      openClientQuestions: readiness.open_questions_sent,
      unreconciledAccounts: readiness.unreconciled.length,
      unclassifiedCents: readiness.unclassified_cents,
    }),
    current,
  };
}

async function loadScopeRows(store: Store, clientId: ID, entities: Entity[], period: Period) {
  const ids = entities.map((e) => e.id);
  const [lines, coa, accounts, accountPeriods, questions, holds, closePeriods] = await Promise.all([
    store.list("report_lines", { where: { entity_id: ids } }),
    store.list("coa_accounts", { where: { entity_id: ids } }),
    store.list("accounts", { where: { entity_id: ids } }),
    store.list("account_periods", { where: { entity_id: ids, period } }),
    store.list("open_questions", { where: { client_id: clientId } }),
    store.list("hold_items", { where: { entity_id: ids, period } }),
    store.list("close_periods", { where: { entity_id: ids, period } }),
  ]);
  return {
    lines,
    coa: coa.filter((a) => a.is_active),
    accounts,
    accountPeriods,
    // Entity separation: only the questions of the entities in this package.
    questions: questions.filter((q) => ids.includes(q.entity_id)),
    holds,
    closePeriods,
  };
}

const PRELIMINARY_ACTION = "package.send_preliminary";
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** Preliminary sends as the audit log recorded them, newest first. */
function preliminarySendsFrom(rows: AuditLog[]): PreliminarySend[] {
  return rows
    .filter((r) => r.action === PRELIMINARY_ACTION)
    .map((r) => {
      const d = r.detail ?? {};
      return {
        email_log_id: typeof d.email_log_id === "string" ? d.email_log_id : null,
        sent_at: typeof d.sent_at === "string" ? d.sent_at : r.created_at,
        to: strings(d.to),
        cc: strings(d.cc),
        attachment: typeof d.attachment === "string" ? d.attachment : "",
        status: d.status === "sent" ? ("sent" as const) : ("simulated" as const),
        unreconciled_accounts: typeof d.unreconciled_accounts === "number" ? d.unreconciled_accounts : 0,
        approved_by: r.actor,
        stored_copy: d.stored_copy === true,
      };
    })
    .sort((a, b) => (a.sent_at < b.sent_at ? 1 : a.sent_at > b.sent_at ? -1 : 0));
}

export async function loadPackageData(store: Store, pkg: FinancialPackage): Promise<PackageData> {
  const client = await store.get("clients", pkg.client_id);
  if (!client) throw new PackageError("This package's client no longer exists.");
  const all = await store.list("entities", { where: { client_id: client.id }, orderBy: "name" });
  const { combined, entities } = scopeEntitiesOf(pkg, all);
  const excluded = all.filter((e) => e.is_excluded);
  const title = combined ? client.name : entities[0].name;
  const shortName = combined ? client.name : entities[0].short_name;

  const [rows, settings, emailLog, preliminaryAudits] = await Promise.all([
    loadScopeRows(store, client.id, entities, pkg.period),
    practiceSettings(store),
    pkg.email_log_id ? store.get("email_logs", pkg.email_log_id) : Promise.resolve(null),
    store.list("audit_logs", { where: { action: PRELIMINARY_ACTION, subject_id: pkg.id } }),
  ]);
  const reports = buildReports({ combined, name: combined ? `${client.name} (combined)` : title, period: pkg.period, entities, excluded, ...rows });

  const docIds = [...new Set(reports.current.map((l) => l.document_id).filter((id): id is ID => Boolean(id)))];
  const docs = docIds.length > 0 ? await store.list("documents", { where: { id: docIds } }) : [];
  const docName = new Map(docs.map((d) => [d.id, d.file_name]));
  const sourcesOf = (report: ReportLine["report"]) => [
    ...new Set(
      reports.current
        .filter((l) => l.report === report)
        .map((l) => (l.document_id ? docName.get(l.document_id) : null))
        .filter((n): n is string => Boolean(n)),
    ),
  ];

  const sent = pkg.status === "sent";
  // Only the final send marks a package sent, and it needs every account reconciled.
  const unreconciledCount = sent ? 0 : reports.readiness.unreconciled.length;
  const preliminary = unreconciledCount > 0;
  const items = clientOpenItems(reports.readiness);
  const openItems = { count: items.count, total_cents: items.total_cents };
  const bases = [...new Set(entities.map((e) => e.accounting_basis))];
  const closeOf = new Map(rows.closePeriods.map((cp) => [cp.entity_id, cp]));

  return {
    pkg,
    client: { id: client.id, name: client.name },
    combined,
    entities: entities.map((e) => ({ id: e.id, name: e.name, short_name: e.short_name })),
    excludedEntities: excluded.map((e) => e.name),
    title,
    shortName,
    period: pkg.period,
    practiceName: settings.practiceName,
    timezone: settings.timezone,
    basis: bases.length === 1 ? bases[0] : null,
    pnl: reports.pnl,
    priorPnl: reports.priorPnl,
    balanceSheet: reports.balanceSheet,
    projectPnl: reports.projectPnl,
    cash: reports.cash,
    combinedView: reports.combinedView,
    trend: reports.trend,
    readiness: reports.readiness,
    commentaryInput: reports.commentaryInput,
    figures: packageFigures({
      commentary: reports.commentaryInput,
      pnl: reports.pnl,
      balanceSheet: reports.balanceSheet,
      projectPnl: reports.projectPnl,
      cash: reports.cash,
      openItemsCents: openItems.total_cents,
      combined: reports.combinedView,
    }),
    sectionHasData: {
      pnl: reports.pnl.has_data,
      balance_sheet: reports.balanceSheet.has_data,
      project_pnl: reports.projectPnl.has_data,
      cash_summary: reports.cash.has_data,
      open_items: true,
    },
    openItems,
    draftedQuestions: items.drafted,
    preliminary,
    unreconciledCount,
    preliminaryNote: preliminary ? preliminaryNotice(unreconciledCount) : null,
    preliminarySends: preliminarySendsFrom(preliminaryAudits),
    fileName:
      (sent ? emailLog?.attachment_names[0] : null) ?? packageFileName(shortName, pkg.period, { combined, preliminary }),
    preparedOn: sent && pkg.sent_at ? todayISO(settings.timezone, new Date(pkg.sent_at)) : todayISO(settings.timezone),
    close: entities.map((e) => ({
      entity_id: e.id,
      short_name: e.short_name,
      status: closeOf.get(e.id)?.status ?? "not_started",
      package_sent_at: closeOf.get(e.id)?.package_sent_at ?? null,
    })),
    sources: { pnl: sourcesOf("pnl"), balance_sheet: sourcesOf("balance_sheet") },
    emailLog,
    providerLabel: emailProviderLabel(),
    claudeConfigured: llmAvailable(),
  };
}

function listOf(names: string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The PDF's input, taken from the view model. */
export function pdfDataOf(data: PackageData): PackagePdfData {
  return {
    practiceName: data.practiceName,
    title: data.title,
    scopeNote: data.combined
      ? `Combined View of ${listOf(data.entities.map((e) => e.name))}. Intercompany balances are eliminated.`
      : null,
    period: data.period,
    preparedOn: data.preparedOn,
    basis: data.basis,
    preliminary: data.preliminary,
    preliminaryNote: data.preliminaryNote,
    commentary: data.pkg.commentary,
    sections: data.pkg.sections,
    pnl: data.pnl,
    balanceSheet: data.balanceSheet,
    projectPnl: data.projectPnl,
    cash: data.cash,
    combined: data.combinedView,
    openItems: data.openItems,
  };
}

// ---------------------------------------------------------------- create

function defaultBody(client: Client, name: string, period: Period, practiceName: string, combined: boolean): string {
  const first = (client.primary_contact_name ?? "").trim().split(/\s+/)[0];
  const month = periodLabel(period, { long: true });
  return [
    `Hi ${first || "there"},`,
    `Attached is the ${month} ${combined ? "combined financial package" : "financial package"} for ${name.trim().replace(/\.+$/, "")}. A short commentary on the month is on the first page, followed by the statements.`,
    "If anything looks off, or you would like to walk through the numbers, reply to this email.",
    `Thank you,\n${practiceName}`,
  ].join("\n\n");
}

/**
 * The package for a client, an entity (or null for the Combined View) and a
 * month, created on first use. There is only ever one.
 *
 * A new package starts with the standard sections, the recipients on the client
 * record (To: primary contact and manager, CC: bookkeeper) and a rules-based
 * commentary when a Profit and Loss is on file.
 */
export async function getOrCreatePackage(
  store: Store,
  user: SessionUser,
  clientId: ID,
  entityId: ID | null,
  period: Period,
): Promise<{ pkg: FinancialPackage; created: boolean }> {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new PackageError("That is not a valid month.");
  const client = await store.get("clients", clientId);
  if (!client || client.is_archived) throw new PackageError("That client was not found.");
  const all = await store.list("entities", { where: { client_id: client.id }, orderBy: "name" });
  const included = all.filter((e) => !e.is_excluded);

  let entity: Entity | null = null;
  if (entityId) {
    entity = all.find((e) => e.id === entityId) ?? null;
    if (!entity) throw new PackageError("That entity does not belong to this client.");
    if (entity.is_excluded) throw new PackageError(`${entity.name} is excluded from closes, so it does not get a package.`);
  } else if (included.length < 2) {
    throw new PackageError("A Combined View needs a client with more than one included entity.");
  }

  const existing = await store.find("financial_packages", { client_id: client.id, entity_id: entityId, period });
  if (existing) return { pkg: existing, created: false };

  const combined = entity === null;
  const entities = entity ? [entity] : included;
  const name = entity ? entity.name : client.name;
  const [rows, settings] = await Promise.all([loadScopeRows(store, client.id, entities, period), practiceSettings(store)]);
  const reports = buildReports({
    combined,
    name: combined ? `${client.name} (combined)` : name,
    period,
    entities,
    excluded: all.filter((e) => e.is_excluded),
    ...rows,
  });

  const to = parseRecipients([client.primary_contact_email ?? "", client.manager_email ?? ""]);
  const cc = parseRecipients([client.bookkeeper_email ?? ""]).filter((e) => !to.includes(e));
  const [pkg] = await store.insert("financial_packages", [
    {
      client_id: client.id,
      entity_id: entity?.id ?? null,
      scope: combined ? "combined" : "entity",
      period,
      status: "draft",
      // No Profit and Loss on file means nothing to write from: the commentary starts empty and the builder says why.
      commentary: reports.pnl.has_data ? rulesCommentary(reports.commentaryInput) : [],
      commentary_source: "rules",
      sections: {
        pnl: true,
        balance_sheet: true,
        project_pnl: reports.projectPnl.has_data,
        cash_summary: true,
        open_items: true,
      },
      to_emails: to,
      cc_emails: cc,
      subject: noEmDash(packageSubject(name, period, combined)),
      body: noEmDash(defaultBody(client, name, period, settings.practiceName, combined)),
    },
  ]);

  await audit(store, user, {
    action: "package.create",
    subject_type: "financial_package",
    subject_id: pkg.id,
    client_id: client.id,
    entity_id: entity?.id ?? null,
    summary: `Started the ${periodLabel(period, { long: true })} ${combined ? "combined package" : "package"} for ${name}`,
    detail: { period, scope: pkg.scope, entities: entities.map((e) => e.short_name) },
  });
  return { pkg, created: true };
}

// ---------------------------------------------------------------- edit

export interface PackagePatch {
  sections?: Partial<PackageSections>;
  commentary?: string[];
  to?: string | string[];
  cc?: string | string[];
  subject?: string;
  body?: string;
}

async function draftPackage(store: Store, id: ID): Promise<FinancialPackage> {
  const pkg = await store.get("financial_packages", id);
  if (!pkg) throw new PackageError("That package was not found.");
  if (pkg.status === "sent") throw new PackageError("This package has been sent and is locked.");
  return pkg;
}

/** Bullets as they are stored: no em dashes, single spaces, nothing empty, one to five of them. */
export function cleanBullets(input: string[]): string[] {
  const bullets = input.map((b) => noEmDash(String(b ?? "")).replace(/\s+/g, " ").trim()).filter(Boolean);
  if (bullets.length === 0) throw new PackageError("Keep at least one commentary bullet.");
  if (bullets.length > MAX_BULLETS) throw new PackageError(`The commentary holds at most ${MAX_BULLETS} bullets.`);
  const long = bullets.find((b) => b.length > MAX_BULLET_CHARS);
  if (long) throw new PackageError(`Keep each bullet under ${MAX_BULLET_CHARS} characters.`);
  return bullets;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Save the CPA's edits to a draft: sections, commentary, recipients, subject and
 * body. Editing the commentary by hand marks its source as manual. A sent
 * package is locked and cannot be edited.
 */
export async function updatePackage(store: Store, user: SessionUser, id: ID, patch: PackagePatch): Promise<FinancialPackage> {
  const pkg = await draftPackage(store, id);
  const next: Partial<FinancialPackage> = {};
  const changed: string[] = [];

  if (patch.sections) {
    const sections = { ...pkg.sections };
    for (const { key } of PACKAGE_SECTIONS) {
      const value = patch.sections[key];
      if (typeof value === "boolean") sections[key] = value;
    }
    if (!same(sections, pkg.sections)) {
      next.sections = sections;
      changed.push("sections");
    }
  }
  if (patch.commentary) {
    const commentary = cleanBullets(patch.commentary);
    if (!same(commentary, pkg.commentary)) {
      next.commentary = commentary;
      next.commentary_source = "manual";
      changed.push("commentary");
    }
  }
  if (patch.to !== undefined || patch.cc !== undefined) {
    const to = patch.to !== undefined ? parseRecipients(patch.to) : pkg.to_emails;
    const cc = (patch.cc !== undefined ? parseRecipients(patch.cc) : pkg.cc_emails).filter((e) => !to.includes(e));
    const bad = invalidRecipients([...to, ...cc]);
    if (bad.length > 0) throw new PackageError(`These addresses do not look right: ${bad.join(", ")}`);
    if (!same(to, pkg.to_emails)) {
      next.to_emails = to;
      changed.push("to");
    }
    if (!same(cc, pkg.cc_emails)) {
      next.cc_emails = cc;
      changed.push("cc");
    }
  }
  if (patch.subject !== undefined) {
    const subject = noEmDash(patch.subject).replace(/\s+/g, " ").trim();
    if (subject !== pkg.subject) {
      next.subject = subject;
      changed.push("subject");
    }
  }
  if (patch.body !== undefined) {
    const body = noEmDash(patch.body).replace(/\r\n/g, "\n").trim();
    if (body !== pkg.body) {
      next.body = body;
      changed.push("body");
    }
  }

  if (changed.length === 0) return pkg;
  const updated = await store.update("financial_packages", pkg.id, { ...next, updated_at: new Date().toISOString() });
  await audit(store, user, {
    action: "package.update",
    subject_type: "financial_package",
    subject_id: pkg.id,
    client_id: pkg.client_id,
    entity_id: pkg.entity_id,
    summary: `Edited the ${periodLabel(pkg.period, { long: true })} package: ${changed.join(", ")}`,
    detail: { changed, ...(next.sections ? { sections: next.sections } : {}), ...(next.commentary ? { bullets: next.commentary.length } : {}) },
  });
  return updated;
}

export interface RegenerateResult {
  pkg: FinancialPackage;
  bullets: string[];
  source: "claude" | "rules";
  /** Why the rules engine wrote it, when it did. */
  note: string | null;
}

/**
 * Redraft the commentary from the package's figures. Claude writes it when
 * configured and its draft passes the figure check; otherwise the rules engine
 * does, and `note` says why. This only drafts: nothing is sent.
 */
export async function regenerateCommentary(store: Store, user: SessionUser, id: ID): Promise<RegenerateResult> {
  const pkg = await draftPackage(store, id);
  const data = await loadPackageData(store, pkg);
  if (!data.pnl.has_data) {
    throw new PackageError(
      `No Profit and Loss is on file for ${periodLabel(pkg.period, { long: true })}, and the commentary is written from its figures. Upload the report, or write the bullets by hand.`,
    );
  }
  const result = await draftCommentary(store, data.commentaryInput, {
    client_id: pkg.client_id,
    entity_id: pkg.entity_id ?? undefined,
    period: pkg.period,
  });
  const bullets = cleanBullets(result.bullets.slice(0, MAX_BULLETS));
  const updated = await store.update("financial_packages", pkg.id, {
    commentary: bullets,
    commentary_source: result.source,
    updated_at: new Date().toISOString(),
  });
  await audit(store, user, {
    action: "package.commentary",
    subject_type: "financial_package",
    subject_id: pkg.id,
    client_id: pkg.client_id,
    entity_id: pkg.entity_id,
    summary: `Redrafted the ${periodLabel(pkg.period, { long: true })} package commentary (${result.source === "claude" ? "Claude" : "rules engine"})`,
    detail: { source: result.source, model: result.model, note: result.note, bullets: bullets.length },
  });
  return { pkg: updated, bullets, source: result.source, note: result.note };
}

// ---------------------------------------------------------------- send

const pdfPath = (id: ID, fileName: string) => `packages/${id}/${fileName}`;
/** A preliminary copy is kept apart from the final file, one folder per email. */
const preliminaryPdfPath = (id: ID, emailLogId: ID, fileName: string) => `packages/${id}/preliminary/${emailLogId}/${fileName}`;

export interface SendResult {
  pkg: FinancialPackage;
  log: EmailLog;
  fileName: string;
  /** True for a preliminary send: the package is still a draft and the close was not touched. */
  preliminary: boolean;
  close: PackageCloseState[];
}

/**
 * Email the package to the client. Called only from an explicit approval
 * click, with the approver's name recorded on the email log and the audit log.
 *
 * `opts.preliminary` is what the CPA approved, and it has to match the books:
 *
 *   false  The final send. Refused while any included account is not
 *          reconciled to $0.00. Marks the package sent, locks it, keeps the
 *          PDF that went out and stamps the close of every entity it covers.
 *   true   A preliminary send. Refused once every account is reconciled. The
 *          PDF and the email body say preliminary. Nothing else changes: the
 *          package stays an editable draft, the close is not stamped, and the
 *          final package can go out later from the same row.
 *
 * If the provider reports a failure nothing is recorded as sent and the error
 * is raised. Without an email provider the send is recorded as simulated.
 */
export async function sendPackage(store: Store, user: SessionUser, id: ID, opts: { preliminary: boolean }): Promise<SendResult> {
  const pkg = await draftPackage(store, id);
  const data = await loadPackageData(store, pkg);

  const blockers = sendBlockers({
    period: pkg.period,
    to: pkg.to_emails,
    subject: pkg.subject,
    body: pkg.body,
    commentary: pkg.commentary,
    sections: pkg.sections,
    sectionHasData: data.sectionHasData,
  });
  if (blockers.length > 0) throw new PackageError(blockers[0]);
  const bad = invalidRecipients([...pkg.to_emails, ...pkg.cc_emails]);
  if (bad.length > 0) throw new PackageError(`These addresses do not look right: ${bad.join(", ")}`);

  const unreconciled = data.readiness.unreconciled.length;
  if (unreconciled > 0 && !opts.preliminary) {
    throw new PackageError(
      `${plural(unreconciled, "account")} ${unreconciled === 1 ? "is" : "are"} not reconciled to $0.00, so the final package cannot go out yet. Tick "Send as preliminary" to send a preliminary copy. It leaves the close open.`,
    );
  }
  if (unreconciled === 0 && opts.preliminary) {
    throw new PackageError(
      "Every included account is now reconciled, so this package is no longer preliminary. Review it and use Approve and Send Package for the final send.",
    );
  }
  const preliminary = unreconciled > 0;
  const fileName = packageFileName(data.shortName, pkg.period, { combined: data.combined, preliminary });
  const pdf = await renderPackagePdf(pdfDataOf({ ...data, preliminary, preliminaryNote: preliminary ? preliminaryNotice(unreconciled) : null }));

  const log = await sendApprovedEmail(store, user.name, {
    kind: "package",
    client_id: pkg.client_id,
    to: pkg.to_emails,
    cc: pkg.cc_emails,
    subject: pkg.subject,
    body: composePackageBody(pkg.body, unreconciled),
    attachments: [{ filename: fileName, content: pdf, contentType: PDF_MIME }],
  });

  const month = periodLabel(pkg.period, { long: true });
  if (log.status === "failed") {
    await audit(store, user, {
      action: "package.send_failed",
      subject_type: "financial_package",
      subject_id: pkg.id,
      client_id: pkg.client_id,
      entity_id: pkg.entity_id,
      summary: `The ${month} ${preliminary ? "preliminary " : ""}package for ${data.title} was not sent: the email provider reported a failure`,
      detail: { email_log_id: log.id, error: log.error, to: log.to_emails, cc: log.cc_emails, preliminary },
    });
    throw new PackageError(`The package was not sent. The email provider said: ${log.error ?? "no reason given"}. Nothing was marked as sent.`);
  }
  const how = log.status === "simulated" ? "Sent (simulated)" : "Sent";

  if (preliminary) {
    // Informs the client and nothing more. The package row and the close are left exactly as they were.
    let storedCopy = false;
    try {
      await store.putFile(preliminaryPdfPath(pkg.id, log.id, fileName), pdf, PDF_MIME);
      storedCopy = true;
    } catch (err) {
      console.error("[packages] could not store the preliminary PDF", err);
    }
    await audit(store, user, {
      action: PRELIMINARY_ACTION,
      subject_type: "financial_package",
      subject_id: pkg.id,
      client_id: pkg.client_id,
      entity_id: pkg.entity_id,
      summary: `${how} the ${month} preliminary package for ${data.title} to ${log.to_emails.join(", ")}. The package is still a draft and the close is still open`,
      detail: {
        sent_at: log.sent_at,
        to: log.to_emails,
        cc: log.cc_emails,
        attachment: fileName,
        attachment_bytes: pdf.byteLength,
        stored_copy: storedCopy,
        email_log_id: log.id,
        status: log.status,
        provider: log.provider,
        unreconciled_accounts: unreconciled,
        unreconciled: data.readiness.unreconciled,
        sections: pkg.sections,
        commentary_source: pkg.commentary_source,
      },
    });
    return { pkg, log, fileName, preliminary: true, close: data.close };
  }

  const now = new Date().toISOString();
  const sent = await store.update("financial_packages", pkg.id, {
    status: "sent",
    approved_by: user.name,
    sent_at: log.sent_at,
    email_log_id: log.id,
    to_emails: log.to_emails,
    cc_emails: log.cc_emails,
    updated_at: now,
  });

  // Keep the exact file that went out, so "Download PDF" on a sent package returns what the client received.
  let storedCopy = false;
  try {
    await store.putFile(pdfPath(pkg.id, fileName), pdf, PDF_MIME);
    storedCopy = true;
  } catch (err) {
    console.error("[packages] could not store the sent PDF", err);
  }

  // A Combined View covers every included entity of the client, and all of their accounts are reconciled here.
  const entities = await store.list("entities", { where: { id: data.entities.map((e) => e.id) } });
  const close: PackageCloseState[] = [];
  for (const entity of entities) {
    const cp = await ensureClosePeriod(store, entity, pkg.period);
    await store.update("close_periods", cp.id, { package_sent_at: log.sent_at, updated_at: now });
    await refreshCloseStatus(store, entity.id, pkg.period);
    const after = await store.get("close_periods", cp.id);
    close.push({
      entity_id: entity.id,
      short_name: entity.short_name,
      status: after?.status ?? cp.status,
      package_sent_at: log.sent_at,
    });
  }

  await audit(store, user, {
    action: "package.send",
    subject_type: "financial_package",
    subject_id: pkg.id,
    client_id: pkg.client_id,
    entity_id: pkg.entity_id,
    summary: `${how} the ${month} package for ${data.title} to ${log.to_emails.join(", ")}`,
    detail: {
      sent_at: log.sent_at,
      to: log.to_emails,
      cc: log.cc_emails,
      attachment: fileName,
      attachment_bytes: pdf.byteLength,
      stored_copy: storedCopy,
      email_log_id: log.id,
      status: log.status,
      provider: log.provider,
      preliminary: false,
      unreconciled_accounts: 0,
      sections: pkg.sections,
      commentary_source: pkg.commentary_source,
      close_status: close.map((c) => ({ entity: c.short_name, status: c.status })),
    },
  });

  return { pkg: sent, log, fileName, preliminary: false, close };
}

/**
 * The package as a PDF. A sent package returns the stored file that was
 * attached to the email. A draft, or a sent package with no stored file, is
 * rendered from the current figures. With `preliminaryLogId`, the copy kept
 * for that preliminary send is returned, or null when there is none.
 */
export async function packagePdf(
  store: Store,
  id: ID,
  opts: { preliminaryLogId?: ID } = {},
): Promise<{ bytes: Uint8Array; fileName: string; asSent: boolean } | null> {
  const pkg = await store.get("financial_packages", id);
  if (!pkg) return null;
  const data = await loadPackageData(store, pkg);
  if (opts.preliminaryLogId) {
    // Only a send recorded against this package can be fetched through it.
    const send = data.preliminarySends.find((p) => p.email_log_id === opts.preliminaryLogId);
    if (!send || !send.email_log_id || !send.attachment) return null;
    try {
      const stored = await store.getFile(preliminaryPdfPath(pkg.id, send.email_log_id, send.attachment));
      return stored ? { bytes: stored, fileName: send.attachment, asSent: true } : null;
    } catch (err) {
      console.error("[packages] could not read the stored preliminary PDF", err);
      return null;
    }
  }
  if (pkg.status === "sent") {
    try {
      const stored = await store.getFile(pdfPath(pkg.id, data.fileName));
      if (stored) return { bytes: stored, fileName: data.fileName, asSent: true };
    } catch (err) {
      console.error("[packages] could not read the stored PDF", err);
    }
  }
  return { bytes: await renderPackagePdf(pdfDataOf(data)), fileName: data.fileName, asSent: false };
}

// ---------------------------------------------------------------- overview (the /packages page)

export interface PackageCard {
  key: string;
  client: { id: ID; name: string };
  /** Null for the Combined View card. */
  entity: PackageEntityRef | null;
  combined: boolean;
  /** The entities the card covers. */
  entityNames: string[];
  closeStatus: CloseStatus;
  readiness: Readiness;
  pkg: FinancialPackage | null;
  /** Preliminary sends of that package, newest first. */
  preliminarySends: PreliminarySend[];
}

export interface PackageGroup {
  client: { id: ID; name: string };
  cards: PackageCard[];
  /** Shown and flagged. They never get a package and are never in the Combined View. */
  excluded: { id: ID; name: string; reason: string | null }[];
}

export interface PackageHistoryRow {
  log: EmailLog;
  clientName: string;
  /** The package this email carried, when it can be matched. */
  packageId: ID | null;
  preliminary: boolean;
}

export interface PackagesOverview {
  groups: PackageGroup[];
  history: PackageHistoryRow[];
}

/**
 * One card per included entity of each client in scope, plus a Combined View
 * card for a client with more than one included entity, and the history of
 * package emails for those clients.
 */
export async function loadPackagesOverview(
  store: Store,
  input: {
    period: Period;
    clients: Client[];
    /** Every entity in scope, excluded ones too. */
    entities: Entity[];
    accounts: Account[];
    accountPeriods: AccountPeriod[];
    closePeriods: ClosePeriod[];
    holds: HoldItem[];
    questions: OpenQuestion[];
  },
): Promise<PackagesOverview> {
  const { period } = input;
  const clientIds = input.clients.map((c) => c.id);
  const included = input.entities.filter((e) => !e.is_excluded);
  const [lines, packages, logs] = await Promise.all([
    store.list("report_lines", { where: { entity_id: included.map((e) => e.id), period } }),
    store.list("financial_packages", { where: { client_id: clientIds } }),
    store.list("email_logs", { where: { kind: "package" }, orderBy: "sent_at", ascending: false }),
  ]);
  // Preliminary sends are read from the audit log, and only for the packages of the clients in scope.
  const preliminaryAudits =
    packages.length > 0
      ? await store.list("audit_logs", { where: { action: PRELIMINARY_ACTION, subject_id: packages.map((p) => p.id) } })
      : [];
  const preliminaryOf = (pkg: FinancialPackage | null): PreliminarySend[] =>
    pkg ? preliminarySendsFrom(preliminaryAudits.filter((a) => a.subject_id === pkg.id)) : [];
  /** The package each preliminary email belongs to, so the history can link to it. */
  const packageOfLog = new Map<ID, ID>();
  for (const a of preliminaryAudits) {
    const logId = a.detail?.email_log_id;
    if (a.subject_id && typeof logId === "string") packageOfLog.set(logId, a.subject_id);
  }

  const readinessFor = (entities: Entity[], labelWithEntity: boolean): Readiness => {
    const ids = new Set(entities.map((e) => e.id));
    const shortOf = new Map(entities.map((e) => [e.id, e.short_name]));
    const accounts = input.accounts.filter((a) => ids.has(a.entity_id));
    return buildReadiness({
      period,
      accounts: labelWithEntity ? accounts.map((a) => ({ ...a, name: `${shortOf.get(a.entity_id) ?? ""} ${a.name}`.trim() })) : accounts,
      accountPeriods: input.accountPeriods.filter((ap) => ids.has(ap.entity_id)),
      questions: input.questions.filter((q) => ids.has(q.entity_id)),
      holds: input.holds.filter((h) => ids.has(h.entity_id)),
      reportLines: lines.filter((l) => ids.has(l.entity_id)),
    });
  };
  const statusOf = (entity: Entity): CloseStatus =>
    input.closePeriods.find((cp) => cp.entity_id === entity.id && cp.period === period)?.status ?? "not_started";

  const groups: PackageGroup[] = input.clients.map((client) => {
    const mine = input.entities.filter((e) => e.client_id === client.id);
    const mineIncluded = mine.filter((e) => !e.is_excluded);
    const ref = { id: client.id, name: client.name };
    const cards: PackageCard[] = mineIncluded.map((entity) => {
      const pkg = packages.find((p) => p.client_id === client.id && p.entity_id === entity.id && p.period === period) ?? null;
      return {
        key: entity.id,
        client: ref,
        entity: { id: entity.id, name: entity.name, short_name: entity.short_name },
        combined: false,
        entityNames: [entity.name],
        closeStatus: statusOf(entity),
        readiness: readinessFor([entity], false),
        pkg,
        preliminarySends: preliminaryOf(pkg),
      };
    });
    if (mineIncluded.length > 1) {
      const pkg = packages.find((p) => p.client_id === client.id && p.entity_id === null && p.period === period) ?? null;
      cards.push({
        key: `${client.id}:combined`,
        client: ref,
        entity: null,
        combined: true,
        entityNames: mineIncluded.map((e) => e.short_name),
        closeStatus: rollupStatus(mineIncluded.map(statusOf)),
        readiness: readinessFor(mineIncluded, true),
        pkg,
        preliminarySends: preliminaryOf(pkg),
      });
    }
    return {
      client: ref,
      cards,
      excluded: mine.filter((e) => e.is_excluded).map((e) => ({ id: e.id, name: e.name, reason: e.exclusion_reason })),
    };
  });

  const clientName = new Map(input.clients.map((c) => [c.id, c.name]));
  const history: PackageHistoryRow[] = logs
    .filter((log) => log.client_id !== null && clientName.has(log.client_id))
    .slice(0, 50)
    .map((log) => ({
      log,
      clientName: clientName.get(log.client_id!) ?? "",
      packageId: packages.find((p) => p.email_log_id === log.id)?.id ?? packageOfLog.get(log.id) ?? null,
      preliminary: /_Preliminary\.pdf$/i.test(log.attachment_names[0] ?? ""),
    }));

  return { groups, history };
}
