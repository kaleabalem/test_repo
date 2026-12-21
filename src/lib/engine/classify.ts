/**
 * Deterministic classifier. Runs before (and regardless of) Claude.
 *
 * The rule of the house is "no guessing": a line is only classified with
 * confidence when a standing rule, a document or a QBO memo backs it. A match on
 * payee name alone is tagged Low Confidence (Payee Only). With no support at all
 * the line goes to Unclassified / Hold and a question is drafted.
 *
 * The guardrails at the bottom of this file are also applied on top of anything
 * Claude returns, so the model can never talk its way past a gate.
 */

import type {
  Account,
  CoaAccount,
  Confidence,
  Entity,
  EvidenceType,
  GuardrailFlag,
  ID,
  ISODate,
  QuestionCategory,
  StandingRule,
} from "@/lib/db/types";
import type { NewRow } from "@/lib/db/defaults";
import { formatDate, formatUsd, noEmDash } from "@/lib/format";

import {
  applyRule,
  buildMemo,
  findRule,
  isStructuredMemo,
  LOW_CONFIDENCE_LABEL,
  normalizePayee,
  normalizeText,
  parseMemo,
  UNCLASSIFIED,
} from "./rules";

export interface ClassifiableLine {
  id: ID;
  account_id: ID;
  posted_date: ISODate;
  amount_cents: number;
  description: string;
}

export interface SiblingAccount {
  account_id: ID;
  entity_id: ID;
  entity_short_name: string;
  account_name: string;
  account_mask: string;
  account_type: Account["account_type"];
  qbo_account_name: string | null;
}

export interface ClassifyContext {
  entity: Entity;
  account: Account;
  rules: StandingRule[];
  coa: CoaAccount[];
  /** Memo already on the matching QBO line, if one exists. */
  qboMemo?: string | null;
  /** Category already on the matching QBO line, if one exists. */
  qboCategory?: string | null;
  qboRowRef?: string | null;
  /** Every other account of the same client, across entities. Used to spot transfers. */
  siblings?: SiblingAccount[];
}

export interface Classification {
  category: string;
  event: string;
  bucket: string;
  payee: string;
  memo: string;
  confidence: Confidence;
  evidence_type: EvidenceType;
  citation: string | null;
  hold_reason: string | null;
  draft_question: string | null;
  guardrail_flags: GuardrailFlag[];
  matched_rule_id: ID | null;
  group_key: string;
  /** pre_approved: a pre-approved standing rule under the entity's auto-lane limit. Still needs batch approval. */
  lane: "pre_approved" | "hold";
  question_audience: "client" | "internal" | null;
  question_category: QuestionCategory | null;
}

// ---------------------------------------------------------------- payee hints

interface PayeeHint {
  re: RegExp;
  /** Candidate COA names, most specific first. */
  categories: string[];
  bucket: string;
  payee: string;
}

/** Common merchants. A hit here is payee-only evidence and is always low confidence. */
const PAYEE_HINTS: PayeeHint[] = [
  { re: /\b(DELTA AIR|UNITED AIR|AMERICAN AIR|SOUTHWEST|JETBLUE|ALASKA AIR|BRITISH AIR|AIR CANADA)/, categories: ["Airfare", "Travel"], bucket: "TRAVEL", payee: "Airline" },
  { re: /\b(UBER|LYFT|TAXI|CURB)\b/, categories: ["Ground Transportation", "Travel"], bucket: "TRAVEL", payee: "Rideshare" },
  { re: /\b(MARRIOTT|HILTON|HYATT|AIRBNB|HOTEL|SHERATON|WESTIN|ACE HOTEL)\b/, categories: ["Lodging", "Hotels", "Travel"], bucket: "TRAVEL", payee: "Lodging" },
  { re: /\b(META ADS|FACEBK|FACEBOOK ADS|GOOGLE ADS|TIKTOK ADS|SPOTIFY AD|YOUTUBE ADS)/, categories: ["Advertising", "Marketing"], bucket: "MARKETING", payee: "Digital ads" },
  { re: /\b(ADOBE|DROPBOX|GOOGLE WORKSPACE|GSUITE|MICROSOFT|SLACK|ZOOM|NOTION|SPLICE|AVID|ABLETON)\b/, categories: ["Software", "Subscriptions", "Dues & Subscriptions"], bucket: "SOFTWARE", payee: "Software subscription" },
  { re: /\b(GUSTO|ADP|PAYCHEX|RIPPLING)\b/, categories: ["Payroll"], bucket: "PAYROLL", payee: "Payroll provider" },
  { re: /\b(SWEETWATER|GUITAR CENTER|REVERB|B&H PHOTO|SAM ASH)\b/, categories: ["Equipment", "Gear", "Supplies"], bucket: "GEAR", payee: "Music gear" },
  { re: /\b(FEDEX|UPS|USPS|DHL)\b/, categories: ["Shipping", "Postage"], bucket: "SHIPPING", payee: "Shipping" },
  { re: /\b(VERIZON|AT&T|T-MOBILE|COMCAST|SPECTRUM)\b/, categories: ["Telephone", "Utilities", "Phone"], bucket: "UTILITIES", payee: "Telecom" },
  { re: /\b(STATE FARM|GEICO|HISCOX|CHUBB|INSURANCE)\b/, categories: ["Insurance"], bucket: "INSURANCE", payee: "Insurance" },
  { re: /\b(SHELL|CHEVRON|EXXON|BP |LOVES|PILOT TRAVEL)\b/, categories: ["Fuel", "Auto", "Travel"], bucket: "TRAVEL", payee: "Fuel" },
  { re: /\b(DOORDASH|GRUBHUB|UBER EATS|STARBUCKS|CHIPOTLE|RESTAURANT|CAFE|DINER)\b/, categories: ["Meals"], bucket: "MEALS", payee: "Meals" },
];

const CARD_PAYMENT_RE =
  /\b(AMEX EPAYMENT|AMERICAN EXPRESS ACH PMT|CARD PAYMENT|CREDIT CARD PMT|CREDIT CRD AUTOPAY|CARDMEMBER SERV|CARD AUTOPAY|E-PAYMENT|EPAY)\b/;
const TRANSFER_RE = /\b(TRANSFER|XFER|TFR|WIRE (IN|OUT)|ZELLE|BOOK TRANSFER)\b/;
const LABEL_ADVANCE_RE = /\b(ADVANCE|RECOUP|RECOUPABLE|TOUR SUPPORT|LABEL FUNDING|RECORDS? (INC|LLC|LTD)?\s*(ADV|ROYALTY ADV))\b/;
const TAX_RE = /\b(IRS|EFTPS|USATAXPYMT|FRANCHISE TAX|DEPT OF REVENUE|DEPARTMENT OF REVENUE|STATE TAX|TAX PAYMENT|HMRC|CRA )\b/;
const PERSONAL_RE = /\b(VENMO|CASH APP|ATM WITHDRAWAL|ATM W\/D|CASH WITHDRAWAL)\b/;
const OWNER_RE = /\b(OWNER DRAW|DISTRIBUTION|MEMBER DRAW)\b/;

// ---------------------------------------------------------------- helpers

/** Pick the first chart-of-accounts name that matches one of the candidates. */
export function resolveCategory(coa: CoaAccount[], candidates: string[]): string | null {
  const active = coa.filter((a) => a.is_active);
  for (const c of candidates) {
    const exact = active.find((a) => a.name.toLowerCase() === c.toLowerCase());
    if (exact) return exact.name;
  }
  for (const c of candidates) {
    const partial = active.find((a) => a.name.toLowerCase().includes(c.toLowerCase()));
    if (partial) return partial.name;
  }
  return null;
}

function question(text: string): string {
  return noEmDash(text).replace(/\s+/g, " ").trim();
}

const CHECK_RE = /^(?:CHECK|CHK|CK)\s*#?\s*(\d{2,})\b/;

function describePayee(description: string): string {
  const check = CHECK_RE.exec(normalizeText(description));
  if (check) return `Check ${check[1]}`;
  const key = normalizePayee(description);
  return key || "this payee";
}

function findSibling(description: string, ctx: ClassifyContext): SiblingAccount | null {
  const text = normalizeText(description);
  for (const s of ctx.siblings ?? []) {
    if (s.account_id === ctx.account.id) continue;
    // Match on the masked last four as it appears in bank text: "...1476", "X1476", "ENDING IN 1476".
    const re = new RegExp(`(\\.{2,}|X+|\\*+|ENDING( IN)? |ACCT ?#? ?)${s.account_mask}\\b`);
    if (re.test(text)) return s;
  }
  return null;
}

// ---------------------------------------------------------------- classify

export function classifyLine(line: ClassifiableLine, ctx: ClassifyContext): Classification {
  const { entity, account, coa } = ctx;
  const text = normalizeText(line.description);
  const abs = Math.abs(line.amount_cents);
  const inflow = line.amount_cents > 0;
  const groupKey = normalizePayee(line.description);
  const payeeText = describePayee(line.description);
  const when = formatDate(line.posted_date, { year: true });
  const flags: GuardrailFlag[] = [];

  const base = {
    group_key: groupKey,
    matched_rule_id: null as ID | null,
    lane: "hold" as const,
  };

  // 1. Standing rule: the strongest evidence. Never reaches Claude.
  const rule = findRule(ctx.rules, line);
  if (rule) {
    const applied = applyRule(rule, line);
    const underAutoLane =
      entity.posting_rules.auto_lane_under_cents !== null &&
      abs < entity.posting_rules.auto_lane_under_cents;
    return {
      ...base,
      ...applied,
      confidence: "high",
      evidence_type: "standing_rule",
      citation: `Standing rule "${rule.name}" (${rule.match_type} "${rule.pattern}")`,
      hold_reason: null,
      draft_question: null,
      guardrail_flags: [],
      matched_rule_id: rule.id,
      lane: rule.pre_approved && underAutoLane ? "pre_approved" : "hold",
      question_audience: null,
      question_category: null,
    };
  }

  // 2. Label advances and recoupable tour support belong on the balance sheet.
  if (inflow && LABEL_ADVANCE_RE.test(text)) {
    flags.push("label_advance");
    if (abs >= entity.posting_rules.stop_threshold_cents) flags.push("over_stop_threshold");
    const liability =
      resolveCategory(coa, ["Label Advances", "Recoupable", "Advances"]) ?? "Label Advances (Recoupable)";
    return {
      ...base,
      category: liability,
      event: "LABEL",
      bucket: "ADVANCE",
      payee: payeeText,
      memo: buildMemo({ event: "LABEL", bucket: "ADVANCE", payee: payeeText, detail: "Recoupable advance", bankText: line.description }),
      confidence: "low",
      evidence_type: "payee_only",
      citation: `Bank text only: "${line.description}"`,
      hold_reason:
        "Looks like a label advance or recoupable tour support. Book to a balance sheet liability, not operating income. Needs the agreement or remittance to confirm.",
      draft_question: question(
        `Is the ${formatUsd(abs)} received on ${when} from ${payeeText} a recoupable advance or tour support? Please send the agreement or remittance statement.`,
      ),
      guardrail_flags: flags,
      question_audience: "internal",
      question_category: "settlements",
    };
  }

  // 3. Evidence already sitting on the QBO line.
  if (ctx.qboMemo && isStructuredMemo(ctx.qboMemo) && ctx.qboCategory && ctx.qboCategory !== UNCLASSIFIED) {
    const parts = parseMemo(ctx.qboMemo)!;
    return {
      ...base,
      category: ctx.qboCategory,
      event: parts.event,
      bucket: parts.bucket,
      payee: parts.payee,
      memo: ctx.qboMemo,
      confidence: "medium",
      evidence_type: "qbo_memo",
      citation: `QBO memo on ${ctx.qboRowRef ?? "matched line"}: "${ctx.qboMemo}"`,
      hold_reason: "Classified from the existing QBO memo. Confirm before posting.",
      draft_question: null,
      guardrail_flags: thresholdFlag(abs, entity, flags),
      question_audience: null,
      question_category: null,
    };
  }

  // 4. Transfers between this client's own accounts.
  const sibling = findSibling(line.description, ctx);
  if (sibling && (TRANSFER_RE.test(text) || CARD_PAYMENT_RE.test(text))) {
    const crossEntity = sibling.entity_id !== entity.id;
    if (crossEntity) flags.push("possible_intercompany");
    const isCard = sibling.account_type === "credit_card";
    const category = crossEntity
      ? (resolveCategory(coa, [
          `Due ${inflow ? "to" : "from"} ${sibling.entity_short_name}`,
          `Due ${inflow ? "from" : "to"} ${sibling.entity_short_name}`,
          "Intercompany",
        ]) ?? `Due ${inflow ? "to" : "from"} ${sibling.entity_short_name}`)
      : (sibling.qbo_account_name ?? sibling.account_name);
    const bucket = crossEntity ? "INTERCOMPANY" : isCard ? "CC PAYMENT" : "TRANSFER";
    const payee = `${sibling.entity_short_name} ...${sibling.account_mask}`;
    return {
      ...base,
      category,
      event: "TRANSFER",
      bucket,
      payee,
      memo: buildMemo({ event: "TRANSFER", bucket, payee, detail: isCard ? "Card payment" : "Account transfer", bankText: line.description }),
      confidence: "medium",
      evidence_type: "payee_only",
      citation: `Bank text references account ...${sibling.account_mask} (${sibling.entity_short_name} ${sibling.account_name})`,
      hold_reason: crossEntity
        ? `Cross-entity ${isCard ? "card payment" : "transfer"} with ${sibling.entity_short_name}. Pair it in the Intercompany Matcher before posting. Never net entities.`
        : `${isCard ? "Card payment" : "Transfer"} to ...${sibling.account_mask}. Post as a transfer, not an expense.`,
      draft_question: null,
      guardrail_flags: thresholdFlag(abs, entity, flags),
      question_audience: crossEntity ? "internal" : null,
      question_category: crossEntity ? "transfers_intercompany" : null,
    };
  }

  // 5. Card payments from a bank account, even when the card is not identified.
  if (!inflow && account.account_type !== "credit_card" && CARD_PAYMENT_RE.test(text)) {
    const cardAccount = resolveCategory(coa.filter((a) => a.account_type === "Credit Card"), [""]);
    return {
      ...base,
      category: cardAccount ?? UNCLASSIFIED,
      event: "TRANSFER",
      bucket: "CC PAYMENT",
      payee: payeeText,
      memo: buildMemo({ event: "TRANSFER", bucket: "CC PAYMENT", payee: payeeText, detail: "Card payment", bankText: line.description }),
      confidence: "low",
      evidence_type: "payee_only",
      citation: `Bank text only: "${line.description}"`,
      hold_reason: "Credit card payment. Post as a transfer to the card account, never as an expense. Confirm which card.",
      draft_question: question(`Which credit card did the ${formatUsd(abs)} payment on ${when} pay down?`),
      guardrail_flags: thresholdFlag(abs, entity, flags),
      question_audience: "internal",
      question_category: "transfers_intercompany",
    };
  }

  // 6. Tax payments: CPA judgment, never a client question.
  if (TAX_RE.test(text)) {
    flags.push("tax");
    return {
      ...base,
      ...unclassified(line, payeeText, "TAX"),
      hold_reason: "Tax payment or refund. Needs the period and form before it can be booked.",
      draft_question: question(
        `Tax ${inflow ? "refund" : "payment"} of ${formatUsd(abs)} on ${when} (${payeeText}): confirm tax year, form and entity before booking.`,
      ),
      guardrail_flags: thresholdFlag(abs, entity, flags),
      question_audience: "internal",
      question_category: "tax_withholding",
    };
  }

  // 7. Personal or owner activity.
  if (PERSONAL_RE.test(text) || OWNER_RE.test(text)) {
    flags.push("personal");
    return {
      ...base,
      ...unclassified(line, payeeText, "OWNER"),
      hold_reason: entity.posting_rules.personal_card_by_merchant
        ? "Possible personal or owner activity. This entity categorizes by what was bought rather than defaulting to Owner Draws, so the purpose is needed."
        : "Possible personal or owner activity. Confirm before booking to Owner Draws.",
      draft_question: question(
        inflow
          ? `What is the ${formatUsd(abs)} received on ${when} via ${payeeText} for, and who sent it?`
          : `What was the ${formatUsd(abs)} ${payeeText} payment on ${when} for, and was it business or personal?`,
      ),
      guardrail_flags: thresholdFlag(abs, entity, flags),
      question_audience: "client",
      question_category: "personal_owner",
    };
  }

  // 8. Known merchant: payee-only evidence, always low confidence.
  if (!inflow) {
    const hint = PAYEE_HINTS.find((h) => h.re.test(text));
    if (hint) {
      const category = resolveCategory(coa, hint.categories);
      if (category) {
        const overThreshold = abs >= entity.posting_rules.stop_threshold_cents;
        return {
          ...base,
          category,
          event: "GENERAL",
          bucket: hint.bucket,
          payee: payeeText,
          memo: buildMemo({ event: "GENERAL", bucket: hint.bucket, payee: payeeText, detail: hint.payee, bankText: line.description }),
          confidence: "low",
          evidence_type: "payee_only",
          citation: `${LOW_CONFIDENCE_LABEL}: merchant name "${payeeText}"`,
          hold_reason: overThreshold
            ? `${LOW_CONFIDENCE_LABEL}, and at or above this entity's stop threshold. Needs a document.`
            : `${LOW_CONFIDENCE_LABEL}. No document, memo or standing rule supports this yet.`,
          draft_question: overThreshold
            ? question(`What was the ${formatUsd(abs)} charge from ${payeeText} on ${when} for? Please send the invoice or receipt.`)
            : null,
          guardrail_flags: thresholdFlag(abs, entity, flags),
          question_audience: overThreshold ? "client" : null,
          question_category: overThreshold ? "card_bank_charges" : null,
        };
      }
    }
  }

  // 9. No support at all: Unclassified / Hold, with a drafted question.
  const over = abs >= entity.posting_rules.stop_threshold_cents;
  return {
    ...base,
    ...unclassified(line, payeeText, ""),
    hold_reason: over
      ? `No supporting document, memo or standing rule, and the amount is at or above this entity's ${formatUsd(entity.posting_rules.stop_threshold_cents)} stop threshold.`
      : "No supporting document, QBO memo or standing rule.",
    draft_question: question(
      inflow
        ? `What is the ${formatUsd(abs)} deposit received on ${when} (${payeeText}) for? Please send the remittance or invoice it relates to.`
        : CHECK_RE.test(text)
          ? `Who was ${payeeText.toLowerCase()} for ${formatUsd(abs)} (cleared ${when}) written to, and what was it for?`
          : `What was the ${formatUsd(abs)} payment to ${payeeText} on ${when} for? Please send the invoice or receipt.`,
    ),
    guardrail_flags: thresholdFlag(abs, entity, flags),
    question_audience: "client",
    question_category: inflow ? "bank_deposits" : "card_bank_charges",
  };
}

function unclassified(line: ClassifiableLine, payee: string, bucket: string) {
  return {
    category: UNCLASSIFIED,
    event: "GENERAL",
    bucket,
    payee,
    memo: buildMemo({ event: "GENERAL", bucket: bucket || "HOLD", payee, detail: "Pending support", bankText: line.description }),
    confidence: "low" as const,
    evidence_type: "none" as const,
    citation: null,
  };
}

function thresholdFlag(abs: number, entity: Entity, flags: GuardrailFlag[]): GuardrailFlag[] {
  if (abs >= entity.posting_rules.stop_threshold_cents && !flags.includes("over_stop_threshold")) {
    return [...flags, "over_stop_threshold"];
  }
  return flags;
}

// ---------------------------------------------------------------- guardrails for model output

/**
 * Clamp anything a model (or a person) proposes to the house rules. Applied to
 * every Claude classification before it is stored:
 *   - payee-only evidence can never be more than medium, and is labeled as such
 *   - no evidence means low confidence and Unclassified / Hold
 *   - a category that is not in the entity's chart of accounts is rejected
 *   - amounts at or above the stop threshold are flagged
 *   - generated text is dash-free
 */
export function enforceGuardrails(
  proposed: Classification,
  line: ClassifiableLine,
  ctx: ClassifyContext,
): Classification {
  const out: Classification = { ...proposed };
  const abs = Math.abs(line.amount_cents);
  const known = new Set(ctx.coa.filter((a) => a.is_active).map((a) => a.name));

  if (out.category !== UNCLASSIFIED && known.size > 0 && !known.has(out.category)) {
    out.category = UNCLASSIFIED;
    out.evidence_type = "none";
    out.hold_reason = `Suggested category is not in ${ctx.entity.short_name}'s chart of accounts.`;
  }
  if (out.evidence_type === "none") {
    out.confidence = "low";
    out.category = UNCLASSIFIED;
    out.citation = null;
  }
  if (out.evidence_type === "payee_only" && out.confidence === "high") out.confidence = "medium";
  if ((out.evidence_type === "document" || out.evidence_type === "qbo_memo" || out.evidence_type === "standing_rule") && !out.citation) {
    // Evidence without a citation is not evidence.
    out.evidence_type = "none";
    out.confidence = "low";
    out.category = UNCLASSIFIED;
  }
  out.guardrail_flags = thresholdFlag(abs, ctx.entity, out.guardrail_flags);
  if (out.confidence !== "high" && !out.hold_reason) {
    out.hold_reason = out.evidence_type === "payee_only" ? `${LOW_CONFIDENCE_LABEL}.` : "Needs CPA review.";
  }
  if (out.category === UNCLASSIFIED && !out.draft_question) {
    out.draft_question = question(
      line.amount_cents > 0
        ? `What is the ${formatUsd(abs)} deposit received on ${formatDate(line.posted_date, { year: true })} for?`
        : `What was the ${formatUsd(abs)} payment on ${formatDate(line.posted_date, { year: true })} for?`,
    );
    out.question_audience = out.question_audience ?? "client";
    out.question_category = out.question_category ?? (line.amount_cents > 0 ? "bank_deposits" : "card_bank_charges");
  }
  out.memo = noEmDash(out.memo);
  out.hold_reason = out.hold_reason ? noEmDash(out.hold_reason) : null;
  out.draft_question = out.draft_question ? question(out.draft_question) : null;
  out.citation = out.citation ? noEmDash(out.citation) : null;
  // The pre-approved lane is only ever granted by a standing rule.
  if (out.evidence_type !== "standing_rule") out.lane = "hold";
  return out;
}

// ---------------------------------------------------------------- holds

/** Turn a classification into a hold row, ready to insert. */
export function toHoldDraft(
  line: ClassifiableLine,
  ctx: Pick<ClassifyContext, "entity" | "qboMemo">,
  c: Classification,
  opts: { period: string; source: "rules" | "claude" | "manual"; model?: string | null; statementLineId?: ID | null; qboTransactionId?: ID | null },
): NewRow<"hold_items"> {
  return {
    entity_id: ctx.entity.id,
    account_id: line.account_id,
    period: opts.period,
    statement_line_id: opts.statementLineId === undefined ? line.id : opts.statementLineId,
    qbo_transaction_id: opts.qboTransactionId ?? null,
    txn_date: line.posted_date,
    amount_cents: line.amount_cents,
    bank_description: line.description,
    qbo_memo: ctx.qboMemo ?? null,
    suggested_category: c.category,
    suggested_event: c.event,
    suggested_bucket: c.bucket,
    suggested_payee: c.payee,
    suggested_memo: c.memo,
    confidence: c.confidence,
    evidence_type: c.evidence_type,
    citation: c.citation,
    hold_reason: c.hold_reason,
    draft_question: c.draft_question,
    guardrail_flags: c.guardrail_flags,
    group_key: c.group_key,
    source: opts.source,
    model: opts.model ?? null,
    matched_rule_id: c.matched_rule_id,
    status: "open",
  };
}

/**
 * The pre-approved lane: a hold matched by a pre-approved standing rule and under
 * the entity's auto-lane limit. These skip individual triage but still wait for
 * the CPA's approval click on the batch.
 */
export function inPreApprovedLane(
  hold: { matched_rule_id: ID | null; amount_cents: number; evidence_type: EvidenceType },
  rulesById: Map<ID, Pick<StandingRule, "pre_approved" | "is_active">>,
  entity: Pick<Entity, "posting_rules">,
): boolean {
  if (!hold.matched_rule_id || hold.evidence_type !== "standing_rule") return false;
  const rule = rulesById.get(hold.matched_rule_id);
  if (!rule || !rule.pre_approved || !rule.is_active) return false;
  const limit = entity.posting_rules.auto_lane_under_cents;
  return limit !== null && Math.abs(hold.amount_cents) < limit;
}
