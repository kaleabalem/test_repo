import "server-only";

import { createHash } from "node:crypto";

import { audit } from "@/lib/audit";
import type { SessionUser } from "@/lib/auth";
import type { Store } from "@/lib/db";
import type {
  Account,
  CertificateStatus,
  Client,
  CoaAccount,
  Deduction,
  DeductionKind,
  DocumentRow,
  Entity,
  ID,
  ISODate,
  IntercompanyPair,
  LoanPayment,
  LoanSchedule,
  Period,
  ProposedAdjustment,
  QboTransaction,
  ShowSettlement,
  StatementLine,
  WithholdingItem,
} from "@/lib/db/types";
import {
  amortize,
  checkLoanSplit,
  detectIntercompany,
  detectLabelAdvances,
  findDepositCandidates,
  levelPayment,
  netPerSettlement,
  settlementStatus,
  type SplitCheck,
} from "@/lib/engine/music";
import { parseMemo } from "@/lib/engine/rules";
import {
  addDays,
  addMonths,
  daysBetween,
  formatDate,
  formatMoney,
  formatUsd,
  maskAccount,
  noEmDash,
  periodBounds,
  periodLabel,
  periodOf,
  todayISO,
} from "@/lib/format";
import { llmAvailable } from "@/lib/llm/client";
import { extractSettlement } from "@/lib/llm/extract";

/**
 * Music and touring modules: show settlements, the recoverable withholding
 * ledger, the label advance guardrail, intercompany pairs and loan splits.
 *
 * Every function here works on one entity at a time (intercompany works on one
 * client and labels both sides). Nothing posts to QBO: corrections are written
 * to `proposed_adjustments` for the CPA to decide. A variance is stored as it
 * is, to the cent, and is never adjusted away.
 */

// ---------------------------------------------------------------- shared

const DEDUCTION_KINDS: DeductionKind[] = [
  "agency_commission",
  "venue_costs",
  "production",
  "vat",
  "withholding",
  "merch_split",
  "vip_split",
  "other",
];

const ISO_DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

function requireDate(value: unknown, label: string): ISODate {
  if (typeof value !== "string" || !ISO_DATE.test(value) || addDays(value, 0) !== value) {
    throw new Error(`${label} is not a valid date.`);
  }
  return value;
}

function requireCents(value: unknown, label: string, min = 0): number {
  if (typeof value !== "number" || !Number.isInteger(value)) throw new Error(`${label} is not a valid amount.`);
  if (value < min) throw new Error(min > 0 ? `${label} must be more than zero.` : `${label} cannot be negative.`);
  return value;
}

function requireText(value: unknown, label: string, max = 200): string {
  const text = typeof value === "string" ? noEmDash(value).replace(/\s+/g, " ").trim() : "";
  if (!text) throw new Error(`${label} is required.`);
  if (text.length > max) throw new Error(`${label} is too long.`);
  return text;
}

function optionalText(value: unknown, max = 2000): string | null {
  if (typeof value !== "string") return null;
  const text = noEmDash(value).trim();
  if (!text) return null;
  if (text.length > max) throw new Error("That note is too long.");
  return text;
}

async function appToday(store: Store): Promise<ISODate> {
  const settings = await store.list("app_settings", { limit: 1 });
  return todayISO(settings[0]?.timezone ?? "America/New_York");
}

/** The entity and its client, checked: the modules are on and the entity takes part in closes. */
async function musicEntity(store: Store, entityId: ID): Promise<{ entity: Entity; client: Client }> {
  const entity = typeof entityId === "string" ? await store.get("entities", entityId) : null;
  if (!entity) throw new Error("That entity could not be found.");
  const client = await store.get("clients", entity.client_id);
  if (!client) throw new Error("That client could not be found.");
  if (!client.music_modules_enabled) {
    throw new Error(`The music and touring modules are turned off for ${client.name}. Turn them on in the client's settings.`);
  }
  if (entity.is_excluded) throw new Error(`${entity.short_name} is excluded and is not worked here.`);
  return { entity, client };
}

const live = (a: ProposedAdjustment) => a.status !== "rejected";

/** Proposals for a QBO row that are still in play (proposed, approved or posted). */
async function liveProposals(store: Store, entityId: ID, rowRef: string): Promise<ProposedAdjustment[]> {
  const rows = await store.list("proposed_adjustments", { where: { entity_id: entityId, qbo_row_ref: rowRef } });
  return rows.filter(live);
}

// ---------------------------------------------------------------- show settlements

export interface SettlementInput {
  entity_id: ID;
  show_date: ISODate;
  venue: string;
  city: string;
  region: string;
  promoter: string | null;
  currency: string;
  gross_guarantee_cents: number;
  overage_cents: number;
  deductions: Deduction[];
  expected_account_id: ID | null;
  /** The settlement document these figures were read from, if one is on file. */
  document_id: ID | null;
  notes: string | null;
}

type SettlementFigures = Pick<ShowSettlement, "gross_guarantee_cents" | "overage_cents" | "deductions" | "document_id">;

/** A show with no figures and no document is still waiting for the signed settlement. */
function unmatchedStatus(s: SettlementFigures): ShowSettlement["status"] {
  const hasFigures = s.gross_guarantee_cents + s.overage_cents > 0 || s.deductions.length > 0 || s.document_id !== null;
  return hasFigures ? "awaiting_deposit" : "awaiting_settlement";
}

function showLabel(s: Pick<ShowSettlement, "venue" | "city" | "show_date">): string {
  return `${s.venue}${s.city ? `, ${s.city}` : ""} (${formatDate(s.show_date, { year: true })})`;
}

function cleanDeductions(input: unknown): Deduction[] {
  if (!Array.isArray(input)) throw new Error("The deductions could not be read.");
  if (input.length > 40) throw new Error("That is too many deductions for one settlement.");
  return input.map((raw, i) => {
    const d = raw as Partial<Deduction>;
    if (!d.kind || !DEDUCTION_KINDS.includes(d.kind)) throw new Error(`Deduction ${i + 1} needs a kind.`);
    return {
      kind: d.kind,
      label: requireText(d.label, `The label of deduction ${i + 1}`, 120),
      amount_cents: requireCents(d.amount_cents, `The amount of deduction ${i + 1}`, 1),
    };
  });
}

async function cleanSettlement(store: Store, entity: Entity, input: SettlementInput) {
  const currency = (typeof input.currency === "string" ? input.currency : "USD").trim().toUpperCase() || "USD";
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error("Currency is a three letter code, for example USD.");
  let expected: Account | null = null;
  if (input.expected_account_id) {
    expected = await store.get("accounts", input.expected_account_id);
    if (!expected || expected.entity_id !== entity.id) {
      throw new Error(`The deposit account must belong to ${entity.short_name}. Entities are never mixed.`);
    }
    if (expected.is_excluded) throw new Error("That account is excluded and cannot receive a matched deposit.");
  }
  let document: DocumentRow | null = null;
  if (input.document_id) {
    document = await store.get("documents", input.document_id);
    if (!document || document.entity_id !== entity.id) throw new Error("That settlement document belongs to a different entity.");
  }
  return {
    show_date: requireDate(input.show_date, "The show date"),
    venue: requireText(input.venue, "The venue"),
    city: typeof input.city === "string" ? noEmDash(input.city).trim().slice(0, 120) : "",
    region: typeof input.region === "string" ? noEmDash(input.region).trim().slice(0, 60) : "",
    promoter: optionalText(input.promoter, 200),
    currency,
    gross_guarantee_cents: requireCents(input.gross_guarantee_cents, "The gross guarantee"),
    overage_cents: requireCents(input.overage_cents, "The overage"),
    deductions: cleanDeductions(input.deductions),
    expected_account_id: expected?.id ?? null,
    document_id: document?.id ?? null,
    notes: optionalText(input.notes),
  };
}

/**
 * Create a settlement, or update one when `id` is given. The net is always
 * recomputed from the line items and stored. If a deposit is already matched,
 * the variance is restated against the new net: it is never forced to zero.
 */
export async function saveSettlement(
  store: Store,
  user: SessionUser,
  input: SettlementInput,
  id?: ID | null,
): Promise<ShowSettlement> {
  const existing = id ? await store.get("show_settlements", id) : null;
  if (id && !existing) throw new Error("That settlement could not be found.");
  const { entity, client } = await musicEntity(store, existing?.entity_id ?? input.entity_id);
  const clean = await cleanSettlement(store, entity, input);
  const net = netPerSettlement(clean);

  if (!existing) {
    const [created] = await store.insert("show_settlements", [
      {
        entity_id: entity.id,
        ...clean,
        net_per_settlement_cents: net,
        status: unmatchedStatus(clean),
      },
    ]);
    await audit(store, user, {
      action: "settlement.create",
      subject_type: "show_settlement",
      subject_id: created.id,
      client_id: client.id,
      entity_id: entity.id,
      summary: `Added settlement for ${showLabel(created)}: net per settlement ${formatMoney(net, { symbol: true, currency: created.currency })}`,
      detail: { net_per_settlement_cents: net, deductions: clean.deductions.length, document_id: clean.document_id },
    });
    return created;
  }

  const matched = existing.matched_deposit_cents;
  const variance = matched === null ? null : matched - net;
  // A recorded explanation covers one variance amount. If the amount moves, the CPA looks again.
  const keepResolved = existing.status === "resolved" && variance !== null && variance !== 0 && variance === existing.variance_cents;
  const status = settlementStatus({
    matched_deposit_cents: matched,
    net_per_settlement_cents: net,
    document_id: clean.document_id,
    status: keepResolved ? "resolved" : unmatchedStatus(clean),
  });
  const updated = await store.update("show_settlements", existing.id, {
    ...clean,
    net_per_settlement_cents: net,
    variance_cents: variance,
    status,
  });
  await audit(store, user, {
    action: "settlement.update",
    subject_type: "show_settlement",
    subject_id: existing.id,
    client_id: client.id,
    entity_id: entity.id,
    summary: `Edited settlement for ${showLabel(updated)}: net per settlement ${formatMoney(net, { symbol: true, currency: updated.currency })}${variance !== null && variance !== 0 ? `, variance ${formatMoney(variance, { symbol: true, currency: updated.currency })}` : ""}`,
    detail: {
      net_before_cents: existing.net_per_settlement_cents,
      net_after_cents: net,
      variance_cents: variance,
      status_before: existing.status,
      status_after: status,
    },
  });
  return updated;
}

/** A bank deposit that could be a settlement, ready to show: every figure with its statement line. */
export interface DepositOption {
  line_id: ID;
  account_id: ID;
  posted_date: ISODate;
  line_no: number;
  description: string;
  amount_cents: number;
  /** Deposit minus net per settlement. */
  variance_cents: number;
  days_after_show: number;
  exact: boolean;
}

/**
 * Deposit candidates for every settlement that has figures but no matched
 * deposit, from that entity's own statement lines. A line already matched to
 * another settlement is not offered twice.
 */
export async function loadDepositOptions(store: Store, settlements: ShowSettlement[]): Promise<Record<ID, DepositOption[]>> {
  const out: Record<ID, DepositOption[]> = {};
  const open = settlements.filter((s) => s.status === "awaiting_deposit" && s.matched_statement_line_id === null);
  const byEntity = new Map<ID, ShowSettlement[]>();
  for (const s of open) byEntity.set(s.entity_id, [...(byEntity.get(s.entity_id) ?? []), s]);

  for (const [entityId, rows] of byEntity) {
    const periods = new Set<Period>();
    for (const s of rows) {
      const first = addMonths(periodOf(addDays(s.show_date, -3)), -1);
      const last = addMonths(periodOf(addDays(s.show_date, 45)), 1);
      for (let p = first; p <= last; p = addMonths(p, 1)) periods.add(p);
    }
    const [lines, accounts, entitySettlements] = await Promise.all([
      store.list("statement_lines", { where: { entity_id: entityId, period: [...periods] } }),
      store.list("accounts", { where: { entity_id: entityId } }),
      store.list("show_settlements", { where: { entity_id: entityId } }),
    ]);
    const excluded = new Set(accounts.filter((a) => a.is_excluded).map((a) => a.id));
    const taken = new Set(entitySettlements.map((s) => s.matched_statement_line_id).filter(Boolean));
    const free = lines.filter((l) => !taken.has(l.id) && !excluded.has(l.account_id));
    for (const s of rows) {
      out[s.id] = findDepositCandidates(s, free).map((c) => ({
        line_id: c.line.id,
        account_id: c.line.account_id,
        posted_date: c.line.posted_date,
        line_no: c.line.line_no,
        description: c.line.description,
        amount_cents: c.line.amount_cents,
        variance_cents: c.variance_cents,
        days_after_show: c.days_after_show,
        exact: c.exact,
      }));
    }
  }
  return out;
}

/**
 * Match the deposit the CPA picked. The variance is the deposit minus the net
 * per settlement, stored as is. Only an exact deposit makes the status Matched.
 */
export async function matchSettlementDeposit(
  store: Store,
  user: SessionUser,
  settlementId: ID,
  statementLineId: ID,
): Promise<ShowSettlement> {
  const s = await store.get("show_settlements", settlementId);
  if (!s) throw new Error("That settlement could not be found.");
  const { entity, client } = await musicEntity(store, s.entity_id);
  if (s.matched_statement_line_id) throw new Error("This settlement already has a matched deposit. Unmatch it first.");
  if (unmatchedStatus(s) === "awaiting_settlement") {
    throw new Error("Enter the signed settlement first. A deposit is only matched against a settlement's net.");
  }
  const line = await store.get("statement_lines", statementLineId);
  if (!line) throw new Error("That statement line could not be found.");
  if (line.entity_id !== s.entity_id) {
    throw new Error(`That deposit belongs to a different entity. ${entity.short_name} settlements are matched only to ${entity.short_name} deposits.`);
  }
  if (line.amount_cents <= 0) throw new Error("Only a deposit can be matched to a settlement.");
  const account = await store.get("accounts", line.account_id);
  if (!account || account.is_excluded) throw new Error("That account is excluded and its lines are not matched here.");
  const taken = await store.find("show_settlements", { matched_statement_line_id: line.id });
  if (taken && taken.id !== s.id) throw new Error(`That deposit is already matched to ${showLabel(taken)}.`);

  const variance = line.amount_cents - s.net_per_settlement_cents;
  const status = settlementStatus({
    matched_deposit_cents: line.amount_cents,
    net_per_settlement_cents: s.net_per_settlement_cents,
    document_id: s.document_id,
    status: "awaiting_deposit",
  });
  const updated = await store.update("show_settlements", s.id, {
    matched_statement_line_id: line.id,
    matched_deposit_cents: line.amount_cents,
    variance_cents: variance,
    status,
  });
  await audit(store, user, {
    action: "settlement.match",
    subject_type: "show_settlement",
    subject_id: s.id,
    client_id: client.id,
    entity_id: entity.id,
    summary: `Matched ${showLabel(s)} to ${account.name} ${maskAccount(account.account_mask)} line ${line.line_no} (${formatDate(line.posted_date, { year: true })}): deposit ${formatUsd(line.amount_cents)}, net per settlement ${formatUsd(s.net_per_settlement_cents)}, variance ${formatUsd(variance)}`,
    detail: { statement_line_id: line.id, line_no: line.line_no, deposit_cents: line.amount_cents, variance_cents: variance, status },
  });
  return updated;
}

export async function unmatchSettlement(store: Store, user: SessionUser, settlementId: ID): Promise<ShowSettlement> {
  const s = await store.get("show_settlements", settlementId);
  if (!s) throw new Error("That settlement could not be found.");
  const { entity, client } = await musicEntity(store, s.entity_id);
  if (!s.matched_statement_line_id && s.matched_deposit_cents === null) throw new Error("This settlement has no matched deposit.");
  const updated = await store.update("show_settlements", s.id, {
    matched_statement_line_id: null,
    matched_deposit_cents: null,
    variance_cents: null,
    status: unmatchedStatus(s),
  });
  await audit(store, user, {
    action: "settlement.unmatch",
    subject_type: "show_settlement",
    subject_id: s.id,
    client_id: client.id,
    entity_id: entity.id,
    summary: `Unmatched the ${formatUsd(s.matched_deposit_cents)} deposit from ${showLabel(s)}`,
    detail: { statement_line_id: s.matched_statement_line_id, deposit_cents: s.matched_deposit_cents, variance_cents: s.variance_cents },
  });
  return updated;
}

/**
 * Record what explains a variance. The variance amount stays on the settlement
 * and stays on screen: resolving it documents the difference, it does not erase it.
 */
export async function resolveSettlementVariance(
  store: Store,
  user: SessionUser,
  settlementId: ID,
  note: string,
): Promise<ShowSettlement> {
  const s = await store.get("show_settlements", settlementId);
  if (!s) throw new Error("That settlement could not be found.");
  const { entity, client } = await musicEntity(store, s.entity_id);
  if (s.status !== "variance" || s.variance_cents === null || s.variance_cents === 0) {
    throw new Error("Only a settlement with an open variance can be resolved.");
  }
  const text = optionalText(note, 1000);
  if (!text || text.length < 5) throw new Error("Write what explains the variance. The note is required.");
  const today = await appToday(store);
  const amount = formatMoney(s.variance_cents, { symbol: true, currency: s.currency });
  const line = `Variance of ${amount} explained on ${formatDate(today, { year: true })} by ${user.name}: ${text}`;
  const updated = await store.update("show_settlements", s.id, {
    status: "resolved",
    notes: [s.notes, line].filter(Boolean).join("\n"),
  });
  await audit(store, user, {
    action: "settlement.resolve",
    subject_type: "show_settlement",
    subject_id: s.id,
    client_id: client.id,
    entity_id: entity.id,
    summary: `Recorded the explanation for the ${amount} variance on ${showLabel(s)}. The variance stays on the settlement.`,
    detail: { variance_cents: s.variance_cents, note: text },
  });
  return updated;
}

/** Put a resolved variance back in front of the CPA. */
export async function reopenSettlementVariance(store: Store, user: SessionUser, settlementId: ID): Promise<ShowSettlement> {
  const s = await store.get("show_settlements", settlementId);
  if (!s) throw new Error("That settlement could not be found.");
  const { entity, client } = await musicEntity(store, s.entity_id);
  if (s.status !== "resolved") throw new Error("This settlement is not resolved.");
  const today = await appToday(store);
  const status = settlementStatus({
    matched_deposit_cents: s.matched_deposit_cents,
    net_per_settlement_cents: s.net_per_settlement_cents,
    document_id: s.document_id,
    status: unmatchedStatus(s),
  });
  const updated = await store.update("show_settlements", s.id, {
    status,
    notes: [s.notes, `Reopened on ${formatDate(today, { year: true })} by ${user.name}.`].filter(Boolean).join("\n"),
  });
  await audit(store, user, {
    action: "settlement.reopen",
    subject_type: "show_settlement",
    subject_id: s.id,
    client_id: client.id,
    entity_id: entity.id,
    summary: `Reopened the variance on ${showLabel(s)}`,
    detail: { variance_cents: s.variance_cents },
  });
  return updated;
}

const MAX_PDF_BYTES = 10 * 1024 * 1024;

/**
 * File a settlement PDF in the vault for its entity. The same file uploaded
 * twice (same SHA-256) is stored once.
 */
export async function storeSettlementDocument(
  store: Store,
  user: SessionUser,
  entity: Entity,
  file: { name: string; bytes: Uint8Array },
  period: Period,
): Promise<DocumentRow> {
  if (file.bytes.length === 0) throw new Error("That file is empty.");
  if (file.bytes.length > MAX_PDF_BYTES) throw new Error("That PDF is larger than 10 MB.");
  const head = Buffer.from(file.bytes.subarray(0, 5)).toString("latin1");
  if (head !== "%PDF-") throw new Error("That file is not a PDF.");
  const sha256 = createHash("sha256").update(file.bytes).digest("hex");
  const existing = await store.find("documents", { entity_id: entity.id, sha256 });
  if (existing) return existing;

  const fileName = file.name.replace(/[^\w.\- ()]+/g, "_").slice(0, 160) || "settlement.pdf";
  const storagePath = `${entity.client_id}/${entity.id}/${period}/settlement-${sha256.slice(0, 12)}.pdf`;
  await store.putFile(storagePath, file.bytes, "application/pdf");
  const [doc] = await store.insert("documents", [
    {
      client_id: entity.client_id,
      entity_id: entity.id,
      period,
      doc_type: "settlement",
      file_name: fileName,
      mime_type: "application/pdf",
      size_bytes: file.bytes.length,
      sha256,
      storage_path: storagePath,
      parse_status: "pending",
      uploaded_by: user.name,
    },
  ]);
  await audit(store, user, {
    action: "document.upload",
    subject_type: "document",
    subject_id: doc.id,
    client_id: entity.client_id,
    entity_id: entity.id,
    summary: `Uploaded settlement ${fileName} for ${entity.short_name}`,
    detail: { doc_type: "settlement", size_bytes: file.bytes.length, sha256 },
  });
  return doc;
}

/** What Claude read from a settlement PDF, for the CPA to review before anything is saved. */
export interface SettlementExtraction {
  document_id: ID;
  file_name: string;
  show_date: ISODate | null;
  venue: string | null;
  city: string | null;
  region: string | null;
  promoter: string | null;
  currency: string;
  gross_guarantee_cents: number;
  overage_cents: number;
  deductions: Deduction[];
  /** Recomputed from the line items. This is the figure the app uses. */
  computed_net_cents: number;
  /** As printed on the document. Shown next to the computed net, never substituted for it. */
  net_printed_cents: number | null;
  withholding_jurisdiction: string | null;
  notes: string;
}

/**
 * Read a settlement PDF with Claude and return the itemized figures to prefill
 * the form. Nothing is saved to the tracker here: the CPA reviews the figures
 * and saves the settlement.
 */
export async function extractSettlementPdf(
  store: Store,
  user: SessionUser,
  entityId: ID,
  file: { name: string; bytes: Uint8Array },
  fallbackPeriod: Period,
): Promise<SettlementExtraction> {
  if (!llmAvailable()) {
    throw new Error("Claude is not configured. Add ANTHROPIC_API_KEY to read settlement PDFs, or enter the figures by hand.");
  }
  const { entity, client } = await musicEntity(store, entityId);
  const doc = await storeSettlementDocument(store, user, entity, file, fallbackPeriod);
  let extracted;
  try {
    extracted = await extractSettlement(store, Buffer.from(file.bytes).toString("base64"), doc.file_name, {
      client_id: client.id,
      entity_id: entity.id,
      period: fallbackPeriod,
    });
  } catch (err) {
    await store.update("documents", doc.id, {
      parse_status: "failed",
      parse_error: err instanceof Error ? err.message.slice(0, 500) : "Extraction failed.",
    });
    throw new Error("Claude could not read that settlement. The PDF is in the vault: enter the figures by hand.");
  }
  const computed = netPerSettlement(extracted);
  await store.update("documents", doc.id, {
    period: extracted.show_date ? periodOf(extracted.show_date) : doc.period,
    parse_status: "parsed",
    parse_error: null,
    parse_summary: {
      parser: "claude",
      model: extracted.model,
      facts: {
        kind: "settlement",
        party: extracted.promoter,
        doc_date: extracted.show_date,
        total_cents: extracted.net_printed_cents,
        summary: `Show settlement${extracted.venue ? ` for ${extracted.venue}` : ""}${extracted.city ? `, ${extracted.city}` : ""}. Net recomputed from line items: ${formatMoney(computed, { symbol: true, currency: extracted.currency })}.`,
      },
    },
  });
  await audit(store, user, {
    action: "settlement.extract",
    subject_type: "document",
    subject_id: doc.id,
    client_id: client.id,
    entity_id: entity.id,
    summary: `Read settlement ${doc.file_name} with Claude: ${extracted.deductions.length} deductions, computed net ${formatMoney(computed, { symbol: true, currency: extracted.currency })}`,
    detail: { computed_net_cents: computed, net_printed_cents: extracted.net_printed_cents, model: extracted.model },
  });
  return {
    document_id: doc.id,
    file_name: doc.file_name,
    show_date: extracted.show_date,
    venue: extracted.venue,
    city: extracted.city,
    region: extracted.region,
    promoter: extracted.promoter,
    currency: extracted.currency,
    gross_guarantee_cents: extracted.gross_guarantee_cents,
    overage_cents: extracted.overage_cents,
    deductions: extracted.deductions,
    computed_net_cents: computed,
    net_printed_cents: extracted.net_printed_cents,
    withholding_jurisdiction: extracted.withholding_jurisdiction,
    notes: noEmDash(extracted.notes),
  };
}

// ---------------------------------------------------------------- withholding ledger

export interface WithholdingInput {
  entity_id: ID;
  settlement_id: ID | null;
  jurisdiction: string;
  form: string;
  tax_year: number;
  show_date: ISODate | null;
  payer: string;
  gross_cents: number;
  withheld_cents: number;
  notes: string | null;
}

export async function createWithholding(store: Store, user: SessionUser, input: WithholdingInput): Promise<WithholdingItem> {
  const { entity, client } = await musicEntity(store, input.entity_id);
  const jurisdiction = requireText(input.jurisdiction, "The jurisdiction", 80);
  const form = typeof input.form === "string" ? noEmDash(input.form).trim().slice(0, 60) : "";
  const taxYear = input.tax_year;
  if (!Number.isInteger(taxYear) || taxYear < 2000 || taxYear > 2100) throw new Error("The tax year is not valid.");
  const withheld = requireCents(input.withheld_cents, "The amount withheld", 1);
  const gross = requireCents(input.gross_cents, "The gross");
  if (gross > 0 && withheld > gross) throw new Error("The amount withheld is more than the gross it was withheld from.");
  const showDate = input.show_date ? requireDate(input.show_date, "The show date") : null;

  let settlement: ShowSettlement | null = null;
  if (input.settlement_id) {
    settlement = await store.get("show_settlements", input.settlement_id);
    if (!settlement || settlement.entity_id !== entity.id) {
      throw new Error(`That settlement belongs to a different entity than ${entity.short_name}.`);
    }
    const linked = await store.list("withholding_items", { where: { settlement_id: settlement.id } });
    if (linked.some((w) => w.jurisdiction.toLowerCase() === jurisdiction.toLowerCase())) {
      throw new Error(`${jurisdiction} withholding for ${showLabel(settlement)} is already in the ledger.`);
    }
  }

  const [created] = await store.insert("withholding_items", [
    {
      entity_id: entity.id,
      settlement_id: settlement?.id ?? null,
      jurisdiction,
      form,
      tax_year: taxYear,
      show_date: showDate,
      payer: requireText(input.payer, "The payer"),
      gross_cents: gross,
      withheld_cents: withheld,
      notes: optionalText(input.notes),
    },
  ]);
  await audit(store, user, {
    action: "withholding.create",
    subject_type: "withholding_item",
    subject_id: created.id,
    client_id: client.id,
    entity_id: entity.id,
    summary: `Added ${formatUsd(withheld)} of ${jurisdiction}${form ? ` ${form}` : ""} withholding for ${taxYear} (${created.payer})`,
    detail: { settlement_id: created.settlement_id, gross_cents: gross, withheld_cents: withheld },
  });
  return created;
}

const CERTIFICATE_LABEL: Record<CertificateStatus, string> = {
  not_requested: "Not requested",
  requested: "Requested",
  received: "Received",
  applied_to_return: "Applied to Return",
};

/**
 * Move a certificate to a status, with the date of that step. Moving back
 * clears the dates of the later steps so the ledger never shows a certificate
 * as received before it was requested.
 */
export async function setCertificateStatus(
  store: Store,
  user: SessionUser,
  id: ID,
  status: CertificateStatus,
  on: ISODate | null,
): Promise<WithholdingItem> {
  const item = await store.get("withholding_items", id);
  if (!item) throw new Error("That withholding item could not be found.");
  const { entity, client } = await musicEntity(store, item.entity_id);
  if (!(status in CERTIFICATE_LABEL)) throw new Error("That certificate status is not valid.");

  const patch: Pick<WithholdingItem, "certificate_status" | "requested_on" | "received_on" | "applied_on"> = {
    certificate_status: status,
    requested_on: item.requested_on,
    received_on: item.received_on,
    applied_on: item.applied_on,
  };
  if (status === "not_requested") {
    patch.requested_on = null;
    patch.received_on = null;
    patch.applied_on = null;
  } else {
    const date = requireDate(on, "The date");
    if (date > (await appToday(store))) throw new Error("That date is in the future.");
    if (status === "requested") {
      patch.requested_on = date;
      patch.received_on = null;
      patch.applied_on = null;
    } else if (status === "received") {
      patch.received_on = date;
      patch.applied_on = null;
    } else {
      patch.applied_on = date;
    }
    if (patch.requested_on && patch.received_on && patch.received_on < patch.requested_on) {
      throw new Error(`Received cannot be before the request on ${formatDate(patch.requested_on, { year: true })}.`);
    }
    const before = patch.received_on ?? patch.requested_on;
    if (patch.applied_on && before && patch.applied_on < before) {
      throw new Error(`Applied to Return cannot be before ${formatDate(before, { year: true })}.`);
    }
  }

  const updated = await store.update("withholding_items", item.id, patch);
  await audit(store, user, {
    action: "withholding.status",
    subject_type: "withholding_item",
    subject_id: item.id,
    client_id: client.id,
    entity_id: entity.id,
    summary: `${item.jurisdiction}${item.form ? ` ${item.form}` : ""} certificate for ${formatUsd(item.withheld_cents)} (${item.payer}): ${CERTIFICATE_LABEL[item.certificate_status]} to ${CERTIFICATE_LABEL[status]}${on && status !== "not_requested" ? ` on ${formatDate(on, { year: true })}` : ""}`,
    detail: { from: item.certificate_status, to: status, requested_on: patch.requested_on, received_on: patch.received_on, applied_on: patch.applied_on },
  });
  return updated;
}

export async function updateWithholdingNotes(store: Store, user: SessionUser, id: ID, notes: string | null): Promise<WithholdingItem> {
  const item = await store.get("withholding_items", id);
  if (!item) throw new Error("That withholding item could not be found.");
  const { entity, client } = await musicEntity(store, item.entity_id);
  const updated = await store.update("withholding_items", item.id, { notes: optionalText(notes) });
  await audit(store, user, {
    action: "withholding.update",
    subject_type: "withholding_item",
    subject_id: item.id,
    client_id: client.id,
    entity_id: entity.id,
    summary: `Edited the notes on ${item.jurisdiction}${item.form ? ` ${item.form}` : ""} withholding (${item.payer})`,
  });
  return updated;
}

// ---------------------------------------------------------------- label advance guardrail

const isLiability = (a: CoaAccount) => a.is_active && /liabilit/i.test(a.account_type);

/** Liability accounts an advance can be reclassed to, with the engine's pick first. */
export function advanceLiabilityOptions(coa: CoaAccount[], suggested: string): string[] {
  const names = coa.filter(isLiability).map((a) => a.name);
  const rest = names.filter((n) => n !== suggested).sort((a, b) => a.localeCompare(b));
  return [suggested, ...rest];
}

/**
 * Propose moving a label advance out of income and into a liability account.
 * This writes a row for the CPA's review queue. Nothing is posted to QBO.
 * One live proposal per QBO row: a second click does not create a duplicate.
 */
export async function proposeAdvanceReclass(
  store: Store,
  user: SessionUser,
  qboTransactionId: ID,
  toAccount: string,
): Promise<ProposedAdjustment> {
  const txn = await store.get("qbo_transactions", qboTransactionId);
  if (!txn) throw new Error("That QBO row could not be found.");
  const { entity, client } = await musicEntity(store, txn.entity_id);
  const coa = await store.list("coa_accounts", { where: { entity_id: entity.id } });
  const finding = detectLabelAdvances([txn], coa)[0];
  if (!finding || !txn.category) throw new Error(`QBO row ${txn.row_ref} is not flagged as a label advance booked to income.`);
  const target = typeof toAccount === "string" ? toAccount.trim() : "";
  if (!advanceLiabilityOptions(coa, finding.liability_account).includes(target)) {
    throw new Error(`Pick a liability account from the ${entity.short_name} chart of accounts.`);
  }
  const existing = await liveProposals(store, entity.id, txn.row_ref);
  if (existing.length > 0) {
    throw new Error(`An adjustment for QBO row ${txn.row_ref} already exists (${existing[0].status}). Open Proposed Adjustments to review it.`);
  }
  const payee = txn.payee || parseMemo(txn.memo)?.payee || "label advance";
  const [created] = await store.insert("proposed_adjustments", [
    {
      entity_id: entity.id,
      period: txn.period,
      qbo_row_ref: txn.row_ref,
      txn_date: txn.txn_date,
      description: `Reclass ${payee} advance from ${txn.category} to ${target}`,
      from_account: txn.category,
      to_account: target,
      amount_cents: txn.amount_cents,
      reason: finding.reason,
      source: "guardrail",
    },
  ]);
  await audit(store, user, {
    action: "advance.propose",
    subject_type: "proposed_adjustment",
    subject_id: created.id,
    client_id: client.id,
    entity_id: entity.id,
    summary: `Proposed reclass of ${formatUsd(txn.amount_cents)} (QBO row ${txn.row_ref}) from ${txn.category} to ${target}. Waiting for CPA review.`,
    detail: { qbo_row_ref: txn.row_ref, from_account: txn.category, to_account: target, amount_cents: txn.amount_cents },
  });
  return created;
}

// ---------------------------------------------------------------- intercompany

/**
 * Look for money that left one of the client's entities and arrived in another
 * during the month, and store each new suggestion. A statement line that is
 * already part of a stored pair (suggested, confirmed or rejected) is skipped,
 * so a scan can be repeated without creating duplicates. Excluded entities and
 * accounts never take part.
 */
export async function scanIntercompany(
  store: Store,
  user: SessionUser,
  clientId: ID,
  period: Period,
): Promise<{ created: IntercompanyPair[]; scanned: number }> {
  const client = typeof clientId === "string" ? await store.get("clients", clientId) : null;
  if (!client) throw new Error("That client could not be found.");
  if (!client.music_modules_enabled) throw new Error(`The music and touring modules are turned off for ${client.name}.`);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new Error("That is not a valid month.");

  const entities = (await store.list("entities", { where: { client_id: client.id } })).filter((e) => !e.is_excluded);
  if (entities.length < 2) throw new Error(`${client.name} has one entity, so there is nothing to pair.`);
  const entityIds = entities.map((e) => e.id);
  const accounts = (await store.list("accounts", { where: { entity_id: entityIds } })).filter((a) => !a.is_excluded && a.is_active);

  // A transfer can leave on the last day of the month and land on the first of the next.
  const window = 3;
  const { start, end } = periodBounds(period);
  const from = addDays(start, -window);
  const to = addDays(end, window);
  const lines = (
    await store.list("statement_lines", {
      where: { entity_id: entityIds, period: [addMonths(period, -1), period, addMonths(period, 1)] },
    })
  ).filter((l) => l.posted_date >= from && l.posted_date <= to);
  const lineById = new Map(lines.map((l) => [l.id, l]));

  const existing = await store.list("intercompany_pairs", { where: { client_id: client.id } });
  const paired = new Set<ID>();
  for (const p of existing) {
    if (p.from_statement_line_id) paired.add(p.from_statement_line_id);
    if (p.to_statement_line_id) paired.add(p.to_statement_line_id);
  }
  // Pairs entered by hand without statement lines still count as "already stored".
  const uncited = existing.filter((p) => p.status !== "rejected" && !p.from_statement_line_id && !p.to_statement_line_id);

  const fresh = detectIntercompany(lines, accounts, entities, paired, window).filter((s) => {
    const arrived = lineById.get(s.to_statement_line_id)?.posted_date ?? s.txn_date;
    if (periodOf(s.txn_date) !== period && periodOf(arrived) !== period) return false;
    return !uncited.some(
      (p) =>
        p.from_account_id === s.from_account_id &&
        p.to_account_id === s.to_account_id &&
        p.amount_cents === s.amount_cents &&
        Math.abs(daysBetween(p.txn_date, s.txn_date)) <= window,
    );
  });

  const created =
    fresh.length > 0
      ? await store.insert(
          "intercompany_pairs",
          fresh.map((s) => ({ client_id: client.id, ...s, status: "suggested" as const, detected_by: "auto" as const })),
        )
      : [];
  await audit(store, user, {
    action: "intercompany.scan",
    subject_type: "client",
    subject_id: client.id,
    client_id: client.id,
    summary: `Scanned ${lines.length} statement lines across ${entities.length} entities for ${periodLabel(period)}: ${created.length} new suggested ${created.length === 1 ? "pair" : "pairs"}`,
    detail: { period, lines: lines.length, created: created.map((p) => p.id) },
  });
  return { created, scanned: lines.length };
}

async function pairContext(store: Store, pair: Pick<IntercompanyPair, "client_id" | "from_entity_id" | "to_entity_id">) {
  const [client, fromEntity, toEntity] = await Promise.all([
    store.get("clients", pair.client_id),
    store.get("entities", pair.from_entity_id),
    store.get("entities", pair.to_entity_id),
  ]);
  if (!client || !fromEntity || !toEntity) throw new Error("That pair refers to an entity that could not be found.");
  if (!client.music_modules_enabled) throw new Error(`The music and touring modules are turned off for ${client.name}.`);
  return { client, fromEntity, toEntity };
}

/**
 * The CPA's decision on a pair. Only confirmed pairs reach the Due-To /
 * Due-From schedule. Rejecting needs a note saying why.
 */
export async function decideIntercompanyPair(
  store: Store,
  user: SessionUser,
  pairId: ID,
  decision: "confirmed" | "rejected",
  note?: string | null,
): Promise<IntercompanyPair> {
  const pair = await store.get("intercompany_pairs", pairId);
  if (!pair) throw new Error("That pair could not be found.");
  const { client, fromEntity, toEntity } = await pairContext(store, pair);
  if (decision !== "confirmed" && decision !== "rejected") throw new Error("That decision is not valid.");
  if (pair.status === decision) throw new Error(`This pair is already ${decision}.`);
  const today = await appToday(store);
  let noteText = pair.note;

  if (decision === "confirmed") {
    if (fromEntity.id === toEntity.id) throw new Error("Both sides are the same entity. That is a transfer, not an intercompany pair.");
    if (fromEntity.client_id !== client.id || toEntity.client_id !== client.id) {
      throw new Error("Both entities must belong to the same client.");
    }
    if (fromEntity.is_excluded || toEntity.is_excluded) throw new Error("An excluded entity cannot be part of a confirmed pair.");
  } else {
    const why = optionalText(note, 500);
    if (!why || why.length < 3) throw new Error("Say why this is not an intercompany pair. The note is required.");
    noteText = [pair.note, `Rejected on ${formatDate(today, { year: true })} by ${user.name}: ${why}`].filter(Boolean).join("\n");
  }

  const updated = await store.update("intercompany_pairs", pair.id, { status: decision, note: noteText });
  await audit(store, user, {
    action: decision === "confirmed" ? "intercompany.confirm" : "intercompany.reject",
    subject_type: "intercompany_pair",
    subject_id: pair.id,
    client_id: client.id,
    summary: `${decision === "confirmed" ? "Confirmed" : "Rejected"} intercompany pair: ${formatUsd(pair.amount_cents)} from ${fromEntity.short_name} to ${toEntity.short_name} on ${formatDate(pair.txn_date, { year: true })}`,
    detail: { from_entity_id: fromEntity.id, to_entity_id: toEntity.id, amount_cents: pair.amount_cents, status_before: pair.status },
  });
  return updated;
}

export interface ManualPairInput {
  client_id: ID;
  from_account_id: ID;
  to_account_id: ID;
  txn_date: ISODate;
  amount_cents: number;
  kind: IntercompanyPair["kind"];
  from_statement_line_id: ID | null;
  to_statement_line_id: ID | null;
  note: string | null;
}

const PAIR_KINDS: IntercompanyPair["kind"][] = ["transfer", "card_payment", "paid_on_behalf"];

/** A pair the CPA enters by hand. Entering it is the confirmation, so it is stored as confirmed. */
export async function addManualPair(store: Store, user: SessionUser, input: ManualPairInput): Promise<IntercompanyPair> {
  const client = typeof input.client_id === "string" ? await store.get("clients", input.client_id) : null;
  if (!client) throw new Error("That client could not be found.");
  if (!client.music_modules_enabled) throw new Error(`The music and touring modules are turned off for ${client.name}.`);
  const [fromAccount, toAccount] = await Promise.all([
    input.from_account_id ? store.get("accounts", input.from_account_id) : null,
    input.to_account_id ? store.get("accounts", input.to_account_id) : null,
  ]);
  if (!fromAccount || !toAccount) throw new Error("Pick the account on each side.");
  if (fromAccount.is_excluded || toAccount.is_excluded) throw new Error("An excluded account cannot be part of a pair.");
  const [fromEntity, toEntity] = await Promise.all([
    store.get("entities", fromAccount.entity_id),
    store.get("entities", toAccount.entity_id),
  ]);
  if (!fromEntity || !toEntity) throw new Error("That account's entity could not be found.");
  if (fromEntity.client_id !== client.id || toEntity.client_id !== client.id) {
    throw new Error(`Both sides must be entities of ${client.name}.`);
  }
  if (fromEntity.id === toEntity.id) {
    throw new Error("Both accounts belong to the same entity. That is a transfer inside one set of books, not an intercompany pair.");
  }
  if (fromEntity.is_excluded || toEntity.is_excluded) throw new Error("An excluded entity cannot be part of a pair.");
  if (!PAIR_KINDS.includes(input.kind)) throw new Error("Pick what kind of pair this is.");
  const date = requireDate(input.txn_date, "The date");
  const amount = requireCents(input.amount_cents, "The amount", 1);

  const existing = await store.list("intercompany_pairs", { where: { client_id: client.id } });
  const cited = new Set<ID>();
  for (const p of existing.filter((x) => x.status !== "rejected")) {
    if (p.from_statement_line_id) cited.add(p.from_statement_line_id);
    if (p.to_statement_line_id) cited.add(p.to_statement_line_id);
  }
  const side = async (lineId: ID | null, account: Account, outflow: boolean): Promise<StatementLine | null> => {
    if (!lineId) return null;
    const line = await store.get("statement_lines", lineId);
    if (!line || line.account_id !== account.id) throw new Error(`That statement line is not on ${account.name} ${maskAccount(account.account_mask)}.`);
    if (outflow ? line.amount_cents >= 0 : line.amount_cents <= 0) {
      throw new Error(outflow ? "The paying side must be money out of that account." : "The receiving side must be money into that account.");
    }
    if (cited.has(line.id)) throw new Error(`Line ${line.line_no} on ${account.name} is already part of another pair.`);
    if (input.kind !== "paid_on_behalf" && Math.abs(line.amount_cents) !== amount) {
      throw new Error(`Line ${line.line_no} is ${formatUsd(Math.abs(line.amount_cents))}, not ${formatUsd(amount)}. A pair is never forced to agree.`);
    }
    return line;
  };
  const fromLine = await side(input.from_statement_line_id, fromAccount, true);
  const toLine = await side(input.to_statement_line_id, toAccount, false);
  const note = optionalText(input.note, 500);
  // A pair with no statement line behind it has to say what supports it.
  if (!fromLine && !toLine && (!note || note.length < 5)) {
    throw new Error("Cite a statement line on at least one side, or say in the note what supports this pair.");
  }

  const [created] = await store.insert("intercompany_pairs", [
    {
      client_id: client.id,
      period: periodOf(date),
      from_entity_id: fromEntity.id,
      to_entity_id: toEntity.id,
      from_account_id: fromAccount.id,
      to_account_id: toAccount.id,
      from_statement_line_id: fromLine?.id ?? null,
      to_statement_line_id: toLine?.id ?? null,
      txn_date: date,
      amount_cents: amount,
      kind: input.kind,
      status: "confirmed",
      detected_by: "manual",
      note,
    },
  ]);
  await audit(store, user, {
    action: "intercompany.add",
    subject_type: "intercompany_pair",
    subject_id: created.id,
    client_id: client.id,
    summary: `Added and confirmed an intercompany pair by hand: ${formatUsd(amount)} from ${fromEntity.short_name} to ${toEntity.short_name} on ${formatDate(date, { year: true })}`,
    detail: { kind: input.kind, from_account_id: fromAccount.id, to_account_id: toAccount.id, amount_cents: amount },
  });
  return created;
}

// ---------------------------------------------------------------- loans

export interface LoanInput {
  entity_id: ID;
  name: string;
  lender: string;
  original_principal_cents: number;
  /** Annual rate in basis points: 6.75% is 675. */
  annual_rate_bps: number;
  term_months: number;
  first_payment_date: ISODate;
  liability_account: string;
  interest_account: string;
  payment_account_id: ID | null;
  match_pattern: string;
  notes: string | null;
}

/** Store a loan with its level payment and full amortization schedule. */
export async function createLoan(
  store: Store,
  user: SessionUser,
  input: LoanInput,
): Promise<{ loan: LoanSchedule; payments: LoanPayment[] }> {
  const { entity, client } = await musicEntity(store, input.entity_id);
  const principal = requireCents(input.original_principal_cents, "The original principal", 1);
  const bps = input.annual_rate_bps;
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new Error("The annual rate must be between 0% and 100%.");
  const term = input.term_months;
  if (!Number.isInteger(term) || term < 1 || term > 600) throw new Error("The term must be between 1 and 600 months.");
  const liability = requireText(input.liability_account, "The liability account", 120);
  const interest = requireText(input.interest_account, "The interest account", 120);
  if (liability.toLowerCase() === interest.toLowerCase()) throw new Error("Principal and interest need two different accounts.");
  let paymentAccount: Account | null = null;
  if (input.payment_account_id) {
    paymentAccount = await store.get("accounts", input.payment_account_id);
    if (!paymentAccount || paymentAccount.entity_id !== entity.id) {
      throw new Error(`The payment account must belong to ${entity.short_name}.`);
    }
  }
  const terms = {
    original_principal_cents: principal,
    annual_rate_bps: bps,
    term_months: term,
    first_payment_date: requireDate(input.first_payment_date, "The first payment date"),
    payment_cents: levelPayment(principal, bps, term),
  };
  const [loan] = await store.insert("loan_schedules", [
    {
      entity_id: entity.id,
      name: requireText(input.name, "The loan name", 120),
      lender: requireText(input.lender, "The lender", 120),
      ...terms,
      liability_account: liability,
      interest_account: interest,
      payment_account_id: paymentAccount?.id ?? null,
      match_pattern: requireText(input.match_pattern, "The bank text that identifies the payment", 120),
      notes: optionalText(input.notes),
    },
  ]);
  const payments = await store.insert(
    "loan_payments",
    amortize(terms).map((row) => ({ loan_id: loan.id, entity_id: entity.id, ...row })),
  );
  await audit(store, user, {
    action: "loan.create",
    subject_type: "loan_schedule",
    subject_id: loan.id,
    client_id: client.id,
    entity_id: entity.id,
    summary: `Added loan "${loan.name}" for ${entity.short_name}: ${formatUsd(principal)} at ${(bps / 100).toFixed(2)}% over ${term} months, payment ${formatUsd(terms.payment_cents)}`,
    detail: { ...terms, payments: payments.length },
  });
  return { loan, payments };
}

async function loanPaymentFor(store: Store, loan: LoanSchedule, period: Period): Promise<LoanPayment> {
  let payments = await store.list("loan_payments", { where: { loan_id: loan.id }, orderBy: "seq" });
  if (payments.length === 0) {
    payments = await store.insert(
      "loan_payments",
      amortize(loan).map((row) => ({ loan_id: loan.id, entity_id: loan.entity_id, ...row })),
    );
  }
  const payment = payments.find((p) => periodOf(p.due_date) === period);
  if (!payment) throw new Error(`"${loan.name}" has no payment due in ${periodLabel(period)}.`);
  return payment;
}

async function loanRegister(store: Store, loan: LoanSchedule, payment: LoanPayment): Promise<QboTransaction[]> {
  const due = periodOf(payment.due_date);
  return store.list("qbo_transactions", {
    where: { entity_id: loan.entity_id, period: [addMonths(due, -1), due, addMonths(due, 1)] },
  });
}

export interface LoanValidation {
  payment: LoanPayment;
  check: SplitCheck;
}

/**
 * Check the month's loan payment against QBO and store the result on the
 * schedule. If no QBO export is on file for the month, nothing is changed: an
 * absent export is not the same as a missing payment.
 */
export async function validateLoanPayment(store: Store, user: SessionUser, loanId: ID, period: Period): Promise<LoanValidation> {
  const loan = await store.get("loan_schedules", loanId);
  if (!loan) throw new Error("That loan could not be found.");
  const { entity, client } = await musicEntity(store, loan.entity_id);
  const payment = await loanPaymentFor(store, loan, period);
  const today = await appToday(store);
  const txns = await loanRegister(store, loan, payment);
  const onFile = txns.filter(
    (t) => t.period === periodOf(payment.due_date) && (!loan.payment_account_id || t.account_id === loan.payment_account_id),
  );
  if (payment.due_date <= today && onFile.length === 0) {
    throw new Error(
      `No QBO export is on file for ${entity.short_name} in ${periodLabel(periodOf(payment.due_date))}. Upload the QBO Transaction Detail for the payment account first.`,
    );
  }
  const check = checkLoanSplit(payment, loan, txns, today);
  const updated = await store.update("loan_payments", payment.id, {
    status: check.status,
    qbo_row_ref: check.qbo_row_ref,
    qbo_principal_cents: check.qbo_principal_cents,
    qbo_interest_cents: check.qbo_interest_cents,
  });
  await audit(store, user, {
    action: "loan.validate",
    subject_type: "loan_payment",
    subject_id: payment.id,
    client_id: client.id,
    entity_id: entity.id,
    summary: `Validated payment ${payment.seq} of "${loan.name}" (due ${formatDate(payment.due_date, { year: true })}) against QBO${check.qbo_row_ref ? ` row ${check.qbo_row_ref}` : ""}: ${check.note}`,
    detail: {
      status: check.status,
      qbo_row_ref: check.qbo_row_ref,
      scheduled_principal_cents: payment.principal_cents,
      scheduled_interest_cents: payment.interest_cents,
      qbo_principal_cents: check.qbo_principal_cents,
      qbo_interest_cents: check.qbo_interest_cents,
    },
  });
  return { payment: updated, check };
}

export interface LoanCorrection {
  from_account: string;
  to_account: string;
  amount_cents: number;
  description: string;
}

/**
 * The reclass entries that bring a QBO loan payment back in line with the
 * schedule. Returns an empty list when the booking cannot be fixed by moving an
 * amount between two accounts (for example a split across several accounts).
 */
export function loanCorrections(
  payment: Pick<LoanPayment, "seq" | "principal_cents" | "interest_cents">,
  loan: Pick<LoanSchedule, "liability_account" | "interest_account">,
  txn: Pick<QboTransaction, "category" | "splits">,
  check: Pick<SplitCheck, "qbo_principal_cents" | "qbo_interest_cents">,
): LoanCorrection[] {
  const qboPrincipal = check.qbo_principal_cents ?? 0;
  const qboInterest = check.qbo_interest_cents ?? 0;
  const overPrincipal = qboPrincipal - payment.principal_cents;
  const overInterest = qboInterest - payment.interest_cents;
  // Interest sitting in the loan balance: the common case when the whole payment is booked to the loan.
  if (overPrincipal > 0 && overPrincipal === -overInterest) {
    return [
      {
        from_account: loan.liability_account,
        to_account: loan.interest_account,
        amount_cents: overPrincipal,
        description: `Split loan payment ${payment.seq}: move interest out of principal`,
      },
    ];
  }
  // Principal sitting in interest expense.
  if (overInterest > 0 && overInterest === -overPrincipal) {
    return [
      {
        from_account: loan.interest_account,
        to_account: loan.liability_account,
        amount_cents: overInterest,
        description: `Split loan payment ${payment.seq}: move principal out of interest`,
      },
    ];
  }
  // The whole payment booked to one unrelated account.
  const single = !txn.splits || txn.splits.length === 0 ? txn.category : null;
  if (single && qboPrincipal === 0 && qboInterest === 0) {
    return [
      {
        from_account: single,
        to_account: loan.liability_account,
        amount_cents: payment.principal_cents,
        description: `Split loan payment ${payment.seq}: move principal to the loan`,
      },
      {
        from_account: single,
        to_account: loan.interest_account,
        amount_cents: payment.interest_cents,
        description: `Split loan payment ${payment.seq}: move interest to interest expense`,
      },
    ].filter((c) => c.amount_cents > 0);
  }
  return [];
}

/**
 * Propose the correction for a loan payment whose QBO split disagrees with the
 * schedule. The check is run again here, so the proposal always reflects QBO as
 * it is on file. Nothing is posted: the rows wait in Proposed Adjustments.
 */
export async function proposeLoanCorrection(store: Store, user: SessionUser, loanId: ID, period: Period): Promise<ProposedAdjustment[]> {
  const loan = await store.get("loan_schedules", loanId);
  if (!loan) throw new Error("That loan could not be found.");
  const { entity, client } = await musicEntity(store, loan.entity_id);
  const payment = await loanPaymentFor(store, loan, period);
  const txns = await loanRegister(store, loan, payment);
  const check = checkLoanSplit(payment, loan, txns, await appToday(store));
  if (check.status !== "split_mismatch" || !check.qbo_row_ref) {
    throw new Error("The QBO split for this payment does not need a correction. Validate against QBO again.");
  }
  const txn = txns.find((t) => t.row_ref === check.qbo_row_ref && !t.is_voided);
  if (!txn) throw new Error(`QBO row ${check.qbo_row_ref} could not be found.`);
  const existing = (await liveProposals(store, entity.id, txn.row_ref)).filter((a) => a.source === "loan");
  if (existing.length > 0) {
    throw new Error(`A correction for QBO row ${txn.row_ref} already exists (${existing[0].status}). Open Proposed Adjustments to review it.`);
  }
  const corrections = loanCorrections(payment, loan, txn, check);
  if (corrections.length === 0) {
    throw new Error(
      `QBO row ${txn.row_ref} is split in a way one reclass cannot fix. Re-enter the split in QBO: ${formatUsd(payment.principal_cents)} to ${loan.liability_account} and ${formatUsd(payment.interest_cents)} to ${loan.interest_account}.`,
    );
  }
  const reason = `Amortization schedule for payment ${payment.seq} of "${loan.name}": ${formatUsd(payment.principal_cents)} principal, ${formatUsd(payment.interest_cents)} interest. QBO row ${txn.row_ref} books ${formatUsd(check.qbo_principal_cents)} to ${loan.liability_account} and ${formatUsd(check.qbo_interest_cents)} to ${loan.interest_account}.`;
  const created = await store.insert(
    "proposed_adjustments",
    corrections.map((c) => ({
      entity_id: entity.id,
      period: txn.period,
      qbo_row_ref: txn.row_ref,
      txn_date: txn.txn_date,
      description: c.description,
      from_account: c.from_account,
      to_account: c.to_account,
      amount_cents: c.amount_cents,
      reason,
      source: "loan" as const,
    })),
  );
  await audit(store, user, {
    action: "loan.propose",
    subject_type: "proposed_adjustment",
    subject_id: created[0].id,
    client_id: client.id,
    entity_id: entity.id,
    summary: `Proposed a correction for loan payment ${payment.seq} (QBO row ${txn.row_ref}): ${corrections.map((c) => `${formatUsd(c.amount_cents)} from ${c.from_account} to ${c.to_account}`).join("; ")}. Waiting for CPA review.`,
    detail: { loan_id: loan.id, payment_seq: payment.seq, qbo_row_ref: txn.row_ref, adjustments: created.map((a) => a.id) },
  });
  return created;
}
