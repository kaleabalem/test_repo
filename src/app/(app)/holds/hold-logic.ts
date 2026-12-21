/**
 * Pure rules of the hold queue, shared by the triage screen and the server
 * actions. Nothing here reads or writes data.
 *
 * `approvalBlockers` is the gate for every approval. The screen uses it to say
 * what is missing; the server runs it again and refuses the approval if anything
 * comes back, so the form is never trusted.
 */

import type {
  EvidenceType,
  GuardrailFlag,
  HoldItem,
  HoldStatus,
  ID,
  QboActionBatch,
  QuestionCategory,
  QuestionStatus,
  Split,
} from "@/lib/db/types";
import { buildMemo, normalizePayee, parseMemo, renderDetail, UNCLASSIFIED } from "@/lib/engine/rules";
import { formatDate, formatUsd, noEmDash } from "@/lib/format";

import { isPlaceholderCategory, SPLIT_CATEGORY } from "../rules/rule-logic";

export { SPLIT_CATEGORY };

// ---------------------------------------------------------------- view models

export interface LinkedQuestion {
  id: ID;
  question_no: number;
  audience: "client" | "internal";
  status: QuestionStatus;
  question_text: string;
  client_answer: string | null;
  /** How many held lines the question covers. */
  line_count: number;
}

/** A hold as the queue shows it: the row plus the facts the screen needs around it. */
export interface HoldView extends HoldItem {
  /** Statement line number this hold came from, cited on the card. */
  line_no: number | null;
  rule_name: string | null;
  /** Matched by a pre-approved standing rule and under the entity's auto-lane limit. */
  in_lane: boolean;
  questions: LinkedQuestion[];
  batch: { batch_no: number; status: QboActionBatch["status"] } | null;
}

export interface CoaOption {
  name: string;
  account_type: string;
  is_balance_sheet: boolean;
}

export interface EntityView {
  id: ID;
  client_id: ID;
  client_code: string;
  short_name: string;
  name: string;
  stop_threshold_cents: number;
  auto_lane_under_cents: number | null;
  structured_memo: boolean;
  coa: CoaOption[];
  /** EVENT and BUCKET values already in use, offered as suggestions while typing. */
  events: string[];
  buckets: string[];
}

export interface ClaudeJobView {
  id: ID;
  status: "queued" | "running" | "done" | "failed";
  total: number;
  done: number;
  error: string | null;
}

export interface AccountView {
  id: ID;
  entity_id: ID;
  name: string;
  mask: string;
  account_type: string;
  /** The account's row for the month, needed to start a Claude review. */
  account_period_id: ID | null;
  /** Open holds Claude could still improve. */
  claude_eligible: number;
  job: ClaudeJobView | null;
}

// ---------------------------------------------------------------- statuses

/** Holds that still need the CPA. */
export const PENDING_STATUSES: HoldStatus[] = ["open", "client_question", "internal_question"];
/** Holds with a decision the CPA approved. */
export const DECIDED_STATUSES: HoldStatus[] = ["approved", "batched", "posted"];
/** Decided or set aside: no longer waiting on anyone. */
export const SETTLED_STATUSES: HoldStatus[] = [...DECIDED_STATUSES, "dismissed"];

export const HOLD_STATUS_LABEL: Record<HoldStatus, string> = {
  open: "Open",
  client_question: "With client",
  internal_question: "Internal question",
  approved: "Approved",
  batched: "In a Chrome batch",
  posted: "Posted in QBO",
  dismissed: "Dismissed",
};

export const STATUS_FILTERS = ["open", "client", "internal", "approved", "dismissed", "all"] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number];

export const STATUS_FILTER_LABEL: Record<StatusFilter, string> = {
  open: "Open",
  client: "With client",
  internal: "Internal",
  approved: "Approved",
  dismissed: "Dismissed",
  all: "All statuses",
};

export function matchesStatusFilter(status: HoldStatus, filter: StatusFilter): boolean {
  switch (filter) {
    case "open":
      return status === "open";
    case "client":
      return status === "client_question";
    case "internal":
      return status === "internal_question";
    case "approved":
      return DECIDED_STATUSES.includes(status);
    case "dismissed":
      return status === "dismissed";
    case "all":
      return true;
  }
}

/** Accepts the filter names and the raw hold statuses used in links from other pages. */
export function parseStatusFilter(raw: string | null | undefined): StatusFilter | null {
  switch ((raw ?? "").toLowerCase()) {
    case "open":
      return "open";
    case "client":
    case "client_question":
      return "client";
    case "internal":
    case "internal_question":
      return "internal";
    case "approved":
    case "batched":
    case "posted":
      return "approved";
    case "dismissed":
      return "dismissed";
    case "all":
    case "pending":
      return "all";
    default:
      return null;
  }
}

export const CONFIDENCE_FILTERS = ["all", "high", "medium", "low", "payee_only", "unclassified"] as const;
export type ConfidenceFilter = (typeof CONFIDENCE_FILTERS)[number];

export const CONFIDENCE_FILTER_LABEL: Record<ConfidenceFilter, string> = {
  all: "Any confidence",
  high: "High",
  medium: "Medium",
  low: "Low",
  payee_only: "Low Confidence (Payee Only)",
  unclassified: "Unclassified / Hold",
};

export function matchesConfidenceFilter(
  hold: Pick<HoldItem, "confidence" | "evidence_type">,
  filter: ConfidenceFilter,
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "payee_only":
      return hold.evidence_type === "payee_only";
    case "unclassified":
      return hold.evidence_type === "none";
    default:
      return hold.confidence === filter;
  }
}

// ---------------------------------------------------------------- guardrail flags

export interface FlagInfo {
  label: string;
  tone: "bad" | "warn";
  explain: (ctx: { entityName: string; stopThresholdCents: number }) => string;
}

export const FLAG_INFO: Record<GuardrailFlag, FlagInfo> = {
  over_stop_threshold: {
    label: "Over stop threshold",
    tone: "bad",
    explain: ({ entityName, stopThresholdCents }) =>
      `An amount at or above ${entityName}'s ${formatUsd(stopThresholdCents)} stop threshold always stops for the CPA. It is never bulk approved and never joins the pre-approved lane.`,
  },
  label_advance: {
    label: "Label advance",
    tone: "bad",
    explain: () =>
      "This looks like a label advance or recoupable tour support. It belongs in a balance sheet liability account, not income, until it is recouped.",
  },
  commingling: {
    label: "Commingling",
    tone: "bad",
    explain: () =>
      "This may belong to another entity or to the owner personally. Do not book it here without support that it is this entity's own activity.",
  },
  related_party: {
    label: "Related party",
    tone: "bad",
    explain: () =>
      "The other side looks like a related party. Document the relationship and the terms before this is booked, and keep the question internal.",
  },
  possible_intercompany: {
    label: "Possible intercompany",
    tone: "warn",
    explain: () =>
      "The bank text points at a sibling entity's account. Book it to a Due to or Due from account and pair it in the Intercompany Matcher. Entities are never netted.",
  },
  personal: {
    label: "Personal or owner",
    tone: "warn",
    explain: () =>
      "This may be personal or owner activity. Confirm what it was for before it touches the business books.",
  },
  tax: {
    label: "Tax",
    tone: "warn",
    explain: () =>
      "This is a tax payment or refund. Confirm the tax year, the form and the entity before booking. Tax questions stay internal.",
  },
};

// ---------------------------------------------------------------- no guessing: basis

export const BASIS_KINDS = ["document", "client_confirmed", "cpa_judgment"] as const;
export type BasisKind = (typeof BASIS_KINDS)[number];

export const BASIS_LABEL: Record<BasisKind, string> = {
  document: "Document on file",
  client_confirmed: "Client confirmed",
  cpa_judgment: "CPA judgment",
};

export interface BasisInput {
  kind: BasisKind | "";
  note: string;
}

/** A suggestion from the payee name alone, or from nothing, is not support. The CPA has to state the basis. */
export function needsBasis(evidence: EvidenceType): boolean {
  return evidence === "payee_only" || evidence === "none";
}

/** The citation stored on the hold: "CPA judgment: recurring software subscription". */
export function basisCitation(basis: { kind: BasisKind; note: string }): string {
  return noEmDash(`${BASIS_LABEL[basis.kind]}: ${basis.note.replace(/\s+/g, " ").trim()}`);
}

/** Read a stored basis citation back into the form (used after a hold is reopened). */
export function parseBasisCitation(citation: string | null | undefined): BasisInput {
  if (citation) {
    for (const kind of BASIS_KINDS) {
      const prefix = `${BASIS_LABEL[kind]}: `;
      if (citation.startsWith(prefix)) return { kind, note: citation.slice(prefix.length) };
    }
  }
  return { kind: "", note: "" };
}

// ---------------------------------------------------------------- classification form

export interface ClassificationInput {
  category: string;
  event: string;
  bucket: string;
  payee: string;
  /** DETAIL part of the memo. May use {month}, {date} and {amount}. */
  detail: string;
}

export interface SplitRowInput {
  category: string;
  /**
   * Cents in the direction of the line: rows add up to the line's absolute
   * amount. A negative row offsets the others (a fee netted out of a deposit).
   */
  amount_cents: number | null;
  /** DETAIL for this row's memo. Blank uses the main detail. */
  memo: string;
}

export interface ApprovalForm {
  classification: ClassificationInput;
  /** Null when the line is not split. */
  splits: SplitRowInput[] | null;
  basis: BasisInput;
  flagsConfirmed: boolean;
}

type HoldSuggestion = Pick<
  HoldItem,
  "suggested_category" | "suggested_event" | "suggested_bucket" | "suggested_payee" | "suggested_memo"
>;

/** Form values to start from: the suggestion, minus the placeholders the classifier uses for unsupported lines. */
export function initialClassification(hold: HoldSuggestion, coaNames: Iterable<string>): ClassificationInput {
  const known = new Set(coaNames);
  const suggested = hold.suggested_category ?? "";
  const usable = suggested !== "" && !isPlaceholderCategory(suggested) && known.has(suggested);
  const parts = parseMemo(hold.suggested_memo);
  const bucket = (hold.suggested_bucket ?? parts?.bucket ?? "").trim();
  const detail = (parts?.detail ?? "").trim();
  return {
    category: usable ? suggested : UNCLASSIFIED,
    event: (hold.suggested_event ?? parts?.event ?? "").trim() || "GENERAL",
    bucket: bucket.toUpperCase() === "HOLD" ? "" : bucket,
    payee: (hold.suggested_payee ?? parts?.payee ?? "").trim(),
    detail: /^pending support$/i.test(detail) ? "" : detail,
  };
}

const tidy = (s: string) => noEmDash(s ?? "").replace(/\s+/g, " ").trim();

/** Trimmed, dash-free values. EVENT and BUCKET are stored in capitals, the way memos show them. */
export function cleanClassification(c: ClassificationInput): ClassificationInput {
  return {
    category: (c.category ?? "").trim(),
    event: tidy(c.event).toUpperCase() || "GENERAL",
    bucket: tidy(c.bucket).toUpperCase(),
    payee: tidy(c.payee),
    detail: tidy(c.detail),
  };
}

type MemoLine = Pick<HoldItem, "txn_date" | "amount_cents" | "bank_description">;

/** The house memo for one line: `EVENT | BUCKET | PAYEE | DETAIL || bank text`, with the line's own bank text. */
export function memoFor(line: MemoLine, raw: ClassificationInput, detailOverride?: string): string {
  const c = cleanClassification(raw);
  const template = tidy(detailOverride ?? "") || c.detail;
  return noEmDash(
    buildMemo({
      event: c.event,
      bucket: c.bucket,
      payee: c.payee,
      detail: renderDetail(template, { posted_date: line.txn_date, amount_cents: line.amount_cents }),
      bankText: line.bank_description,
    }),
  );
}

// ---------------------------------------------------------------- splits

export interface SplitStatus {
  /** Sum of the rows that have an amount. */
  total_cents: number;
  /** The line's absolute amount: what the rows must add up to. */
  target_cents: number;
  /** Target minus total. Zero means the split ties to the cent. */
  difference_cents: number;
  complete: boolean;
}

export function splitStatus(lineAmountCents: number, rows: Pick<SplitRowInput, "amount_cents">[]): SplitStatus {
  const total = rows.reduce((s, r) => s + (r.amount_cents ?? 0), 0);
  const target = Math.abs(lineAmountCents);
  return {
    total_cents: total,
    target_cents: target,
    difference_cents: target - total,
    complete: rows.length >= 2 && rows.every((r) => r.amount_cents !== null && r.amount_cents !== 0) && total === target,
  };
}

/** "$30.00 still to assign" or "$30.00 over the line amount". */
export function splitDifferenceLabel(status: SplitStatus): string {
  const d = status.difference_cents;
  if (d === 0) return "Ties to the line amount";
  return d > 0 ? `${formatUsd(d)} still to assign` : `${formatUsd(-d)} over the line amount`;
}

/** Split rows as stored on the hold: signed like the line, each with its own structured memo. */
export function storedSplits(line: MemoLine, classification: ClassificationInput, rows: SplitRowInput[]): Split[] {
  const sign = line.amount_cents < 0 ? -1 : 1;
  return rows.map((r) => ({
    category: r.category.trim(),
    amount_cents: sign * (r.amount_cents ?? 0),
    memo: memoFor(line, classification, r.memo),
  }));
}

// ---------------------------------------------------------------- the approval gate

export type ApprovalField = "category" | "bucket" | "payee" | "detail" | "split" | "basis" | "basis_note" | "flags";

export interface ApprovalBlocker {
  field: ApprovalField;
  message: string;
  /** Split row the blocker is about. */
  row?: number;
}

function categoryProblem(category: string, known: Set<string>): string | null {
  const name = (category ?? "").trim();
  if (!name || name === UNCLASSIFIED) return `Choose a QBO category. ${UNCLASSIFIED} can never be approved.`;
  if (isPlaceholderCategory(name)) return `"${name}" is not a classification. Choose the real category.`;
  if (!known.has(name)) return `"${name}" is not an active account in this entity's chart of accounts.`;
  return null;
}

/**
 * Everything that stops one hold from being approved with these form values,
 * in form order. Empty means it can be approved.
 */
export function approvalBlockers(
  hold: Pick<HoldItem, "amount_cents" | "evidence_type" | "guardrail_flags">,
  form: ApprovalForm,
  ctx: { coaNames: Iterable<string>; structuredMemo: boolean },
): ApprovalBlocker[] {
  const out: ApprovalBlocker[] = [];
  const known = new Set(ctx.coaNames);
  const c = cleanClassification(form.classification);

  if (form.splits === null) {
    const problem = categoryProblem(c.category, known);
    if (problem) out.push({ field: "category", message: problem });
  }
  if (ctx.structuredMemo) {
    if (!c.bucket) out.push({ field: "bucket", message: "Enter the BUCKET for the memo." });
    if (!c.payee) out.push({ field: "payee", message: "Enter the PAYEE for the memo." });
    if (!c.detail) out.push({ field: "detail", message: "Enter the DETAIL for the memo." });
  }

  if (form.splits !== null) {
    const rows = form.splits;
    if (rows.length < 2) out.push({ field: "split", row: 0, message: "A split needs at least two rows." });
    let amountsOk = rows.length >= 2;
    rows.forEach((r, i) => {
      const problem = categoryProblem(r.category, known);
      if (problem) out.push({ field: "split", row: i, message: `Split row ${i + 1}: ${problem}` });
      if (r.amount_cents === null || r.amount_cents === 0 || !Number.isInteger(r.amount_cents)) {
        amountsOk = false;
        out.push({ field: "split", row: i, message: `Split row ${i + 1}: enter an amount.` });
      }
    });
    if (amountsOk) {
      const s = splitStatus(hold.amount_cents, rows);
      if (s.difference_cents !== 0) {
        out.push({
          field: "split",
          row: 0,
          message: `The split rows add up to ${formatUsd(s.total_cents)} and the line is ${formatUsd(s.target_cents)}: ${splitDifferenceLabel(s)}.`,
        });
      }
    }
  }

  if (needsBasis(hold.evidence_type)) {
    if (!form.basis.kind || !BASIS_KINDS.includes(form.basis.kind)) {
      out.push({
        field: "basis",
        message:
          hold.evidence_type === "none"
            ? "Nothing supports a category for this line yet. State the basis: a document on file, the client's confirmation or your own judgment."
            : "The suggestion rests on the payee name alone. State the basis: a document on file, the client's confirmation or your own judgment.",
      });
    }
    if (form.basis.note.replace(/\s+/g, " ").trim().length < 3) {
      out.push({ field: "basis_note", message: "Add a short note on the basis, so the approval can be traced later." });
    }
  }

  if (hold.guardrail_flags.length > 0 && !form.flagsConfirmed) {
    out.push({ field: "flags", message: "Confirm that you reviewed the guardrail flags on this line." });
  }
  return out;
}

// ---------------------------------------------------------------- questions

export const QUESTION_CATEGORY_LABEL: Record<QuestionCategory, string> = {
  bank_deposits: "Bank Deposits",
  card_bank_charges: "Card and Bank Charges",
  settlements: "Settlements",
  personal_owner: "Personal or Owner Payments",
  transfers_intercompany: "Transfers and Intercompany",
  tax_withholding: "Tax and Withholding",
  documents_needed: "Documents Still Needed",
  other: "Other",
};

type QuestionLine = Pick<
  HoldItem,
  "amount_cents" | "txn_date" | "bank_description" | "guardrail_flags" | "draft_question" | "group_key"
>;

/** The open-items group a question about these lines belongs in. Mirrors the classifier's own choice. */
export function defaultQuestionCategory(lines: QuestionLine[]): QuestionCategory {
  const flags = new Set(lines.flatMap((l) => l.guardrail_flags));
  if (flags.has("tax")) return "tax_withholding";
  if (flags.has("personal")) return "personal_owner";
  if (flags.has("possible_intercompany")) return "transfers_intercompany";
  if (flags.has("label_advance")) return "settlements";
  return lines.every((l) => l.amount_cents > 0) ? "bank_deposits" : "card_bank_charges";
}

/** Tax, related-party and intercompany questions are CPA judgment calls: suggest keeping them internal. */
export function suggestsInternal(lines: Pick<HoldItem, "guardrail_flags">[]): boolean {
  return lines.some((l) =>
    l.guardrail_flags.some((f) => f === "tax" || f === "related_party" || f === "possible_intercompany" || f === "label_advance"),
  );
}

const CHECK_RE = /^(?:CHECK|CHK|CK)\s*#?\s*(\d{2,})\b/i;

function payeeText(description: string): string {
  const check = CHECK_RE.exec(description.trim());
  if (check) return `check ${check[1]}`;
  return normalizePayee(description) || "this payee";
}

/** A one-line question to start from. One line uses the classifier's draft; a group asks once for all of them. */
export function draftQuestionFor(lines: QuestionLine[]): string {
  if (lines.length === 0) return "";
  if (lines.length === 1) {
    const l = lines[0];
    if (l.draft_question) return l.draft_question;
    const abs = Math.abs(l.amount_cents);
    const when = formatDate(l.txn_date, { year: true });
    const who = payeeText(l.bank_description);
    return l.amount_cents > 0
      ? `What is the ${formatUsd(abs)} deposit received on ${when} (${who}) for? Please send the remittance or invoice it relates to.`
      : `What was the ${formatUsd(abs)} payment to ${who} on ${when} for? Please send the invoice or receipt.`;
  }
  const dates = lines.map((l) => l.txn_date).sort();
  const total = lines.reduce((s, l) => s + Math.abs(l.amount_cents), 0);
  const allIn = lines.every((l) => l.amount_cents > 0);
  const allOut = lines.every((l) => l.amount_cents < 0);
  const who = payeeText(lines[0].bank_description);
  const kind = allIn ? `deposits from ${who}` : allOut ? `payments to ${who}` : `transactions with ${who}`;
  const span =
    dates[0] === dates[dates.length - 1]
      ? `on ${formatDate(dates[0], { year: true })}`
      : `between ${formatDate(dates[0])} and ${formatDate(dates[dates.length - 1], { year: true })}`;
  return `There are ${lines.length} ${kind} ${span}, totaling ${formatUsd(total)}. What were these for? Please send the receipts or a short description.`;
}

// ---------------------------------------------------------------- grouping

/** Check numbers are different payees every time, so checks are never treated as one repetitive charge. */
export function isGroupable(hold: Pick<HoldItem, "group_key" | "bank_description">): boolean {
  return hold.group_key.trim() !== "" && !CHECK_RE.test(hold.bank_description.trim());
}

/** Holds Claude can still improve. Mirrors the rule in the classification service. */
export function claudeEligible(
  hold: Pick<HoldItem, "status" | "evidence_type" | "source" | "statement_line_id">,
): boolean {
  return (
    hold.status === "open" &&
    hold.evidence_type !== "standing_rule" &&
    hold.source !== "claude" &&
    hold.statement_line_id !== null
  );
}
