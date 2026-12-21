import "server-only";

import { z } from "zod";

import type { Store } from "@/lib/db";
import type { AccountType, Deduction, DeductionKind, ISODate } from "@/lib/db/types";
import { toCents } from "@/lib/format";

import { callStructured, type ContentBlock, type LlmScope } from "./client";
import { HOUSE_RULES } from "./prompts";

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const iso = (s: string | null): ISODate | null => (s && ISO.test(s) ? s : null);

/** The PDF block. Cached, so paging through a long statement re-reads it at a fraction of the price. */
function pdfBlock(base64: string, title: string): ContentBlock {
  return {
    type: "document",
    source: { type: "base64", media_type: "application/pdf", data: base64 },
    title,
    cache_control: { type: "ephemeral" },
  };
}

// ---------------------------------------------------------------- statements

const MetaSchema = z.object({
  account_last4: z.string().nullable().describe("Last four characters of the account or card number, digits only."),
  institution: z.string().nullable(),
  statement_start_date: z.string().nullable().describe("YYYY-MM-DD"),
  statement_end_date: z.string().nullable().describe("YYYY-MM-DD"),
  opening_balance: z.string().nullable().describe("As printed, plain decimal, e.g. 12345.67"),
  ending_balance: z.string().nullable().describe("As printed, plain decimal"),
  page_count: z.number().int(),
  transaction_pages: z.array(z.number().int()).describe("1-based page numbers that list transactions."),
  notes: z.string().describe("Anything unusual: missing pages, illegible areas, multiple accounts in one file. Empty if none."),
});

export interface StatementMeta {
  account_last4: string | null;
  institution: string | null;
  statement_start_date: ISODate | null;
  statement_end_date: ISODate | null;
  opening_balance_cents: number | null;
  ending_balance_cents: number | null;
  page_count: number;
  transaction_pages: number[];
  notes: string;
  model: string;
}

/** Card balances are printed as an amount owed; the app stores them negative. */
const signBalance = (cents: number | null, type: AccountType) =>
  cents === null ? null : type === "credit_card" ? -Math.abs(cents) : cents;

export async function extractStatementMeta(
  store: Store,
  pdfBase64: string,
  fileName: string,
  accountType: AccountType,
  scope?: LlmScope,
): Promise<StatementMeta> {
  const res = await callStructured(store, {
    task: "extract",
    tier: "fast",
    effort: "low",
    system: [{ text: HOUSE_RULES }],
    content: [
      pdfBlock(pdfBase64, fileName),
      {
        type: "text",
        text: `This is a ${accountType === "credit_card" ? "credit card" : "bank"} statement. Read the summary information only: the account's last four digits, the institution, the statement period, the opening (previous) balance and the ending (new) balance exactly as printed, the total number of pages, and which pages list individual transactions.

Report only the last four digits of the account number. If a value is not printed or you cannot read it with confidence, return null and say why in notes. Do not compute a balance that is not printed.`,
      },
    ],
    schema: MetaSchema,
    maxTokens: 4000,
    scope,
  });
  const m = res.data;
  return {
    account_last4: m.account_last4 ? m.account_last4.replace(/\D/g, "").slice(-4) || null : null,
    institution: m.institution,
    statement_start_date: iso(m.statement_start_date),
    statement_end_date: iso(m.statement_end_date),
    opening_balance_cents: signBalance(toCents(m.opening_balance), accountType),
    ending_balance_cents: signBalance(toCents(m.ending_balance), accountType),
    page_count: Math.max(1, m.page_count),
    transaction_pages: [...new Set(m.transaction_pages)].filter((p) => p >= 1).sort((a, b) => a - b),
    notes: m.notes,
    model: res.model,
  };
}

const LinesSchema = z.object({
  lines: z.array(
    z.object({
      page: z.number().int(),
      date: z.string().describe("Posting date, YYYY-MM-DD. Use the statement period to resolve the year."),
      description: z.string().describe("The bank's text exactly as printed, on one line."),
      amount: z.string().describe("Positive decimal as printed, e.g. 1234.56"),
      direction: z
        .enum(["in", "out"])
        .describe('"in": deposit, credit, refund, or a payment made to a card. "out": withdrawal, check, fee, card purchase or interest charge.'),
      running_balance: z.string().nullable().describe("Balance column for this row if the statement prints one, else null."),
      check_number: z.string().nullable(),
      uncertain: z.boolean().describe("True if any digit, the date or the direction was hard to read."),
      uncertainty_note: z.string().nullable().describe("What exactly was unclear, e.g. 'amount could be 189.00 or 139.00'."),
    }),
  ),
});

export interface ExtractedLine {
  page: number;
  posted_date: ISODate;
  description: string;
  amount_cents: number;
  running_balance_cents: number | null;
  check_number: string | null;
  ocr_flag: boolean;
  ocr_note: string | null;
}

/**
 * Transcribe the transactions on a range of pages. Called once per window of pages
 * so a 500+ line statement is processed in resumable steps with progress.
 */
export async function extractStatementPages(
  store: Store,
  pdfBase64: string,
  fileName: string,
  accountType: AccountType,
  fromPage: number,
  toPage: number,
  period: { start: ISODate | null; end: ISODate | null },
  scope?: LlmScope,
): Promise<{ lines: ExtractedLine[]; model: string }> {
  const res = await callStructured(store, {
    task: "extract",
    tier: "fast",
    effort: "medium",
    system: [{ text: HOUSE_RULES }],
    content: [
      pdfBlock(pdfBase64, fileName),
      {
        type: "text",
        text: `Transcribe every transaction printed on page${fromPage === toPage ? ` ${fromPage}` : `s ${fromPage} through ${toPage}`} of this ${accountType === "credit_card" ? "credit card" : "bank"} statement${period.start && period.end ? ` (statement period ${period.start} to ${period.end})` : ""}, in the order printed.

This is transcription, not interpretation. Copy each description as printed. Copy each amount digit for digit. If a row continues from the previous page, include it once. Skip subtotals, daily balance summaries, and "balance forward" rows: only real transactions.

If you cannot read a digit, a date or which column an amount is in with full confidence, still give your best reading and set uncertain to true with a note saying what was unclear. Flagging a doubtful row is far better than a clean-looking wrong amount: the application checks that the lines add up to the statement's ending balance, and a person verifies every flagged row.`,
      },
    ],
    schema: LinesSchema,
    maxTokens: 32_000,
    scope,
  });

  const lines: ExtractedLine[] = [];
  for (const l of res.data.lines) {
    const cents = toCents(l.amount);
    const date = iso(l.date);
    if (cents === null || !date) {
      // Never drop a row silently and never invent a value: keep it, flagged, at zero.
      lines.push({
        page: l.page,
        posted_date: date ?? period.end ?? period.start ?? "1970-01-01",
        description: l.description,
        amount_cents: 0,
        running_balance_cents: null,
        check_number: l.check_number,
        ocr_flag: true,
        ocr_note: `Could not read ${cents === null ? `the amount ("${l.amount}")` : `the date ("${l.date}")`}. Enter it by hand from the statement.`,
      });
      continue;
    }
    const signed = l.direction === "in" ? Math.abs(cents) : -Math.abs(cents);
    const balance = toCents(l.running_balance);
    lines.push({
      page: l.page,
      posted_date: date,
      description: l.description.replace(/\s+/g, " ").trim(),
      amount_cents: signed,
      running_balance_cents: balance === null ? null : accountType === "credit_card" ? -Math.abs(balance) : balance,
      check_number: l.check_number,
      ocr_flag: l.uncertain,
      ocr_note: l.uncertain ? (l.uncertainty_note ?? "A digit or date was unclear in the PDF.") : null,
    });
  }
  return { lines, model: res.model };
}

// ---------------------------------------------------------------- supporting documents

const FactsSchema = z.object({
  kind: z.string().describe("invoice, receipt, settlement, wire confirmation, contract, loan schedule, or other"),
  party: z.string().nullable().describe("The vendor, payer or counterparty."),
  doc_date: z.string().nullable().describe("YYYY-MM-DD"),
  total: z.string().nullable().describe("The total or amount paid, plain decimal."),
  summary: z.string().describe("One sentence: what this document is and what the money was for."),
});

export interface DocumentFacts {
  kind: string;
  party: string | null;
  doc_date: ISODate | null;
  total_cents: number | null;
  summary: string;
}

/** Read the few facts that let a supporting document back a classification. */
export async function extractDocumentFacts(
  store: Store,
  pdfBase64: string,
  fileName: string,
  scope?: LlmScope,
): Promise<DocumentFacts & { model: string }> {
  const res = await callStructured(store, {
    task: "extract",
    tier: "fast",
    effort: "low",
    system: [{ text: HOUSE_RULES }],
    content: [
      pdfBlock(pdfBase64, fileName),
      {
        type: "text",
        text: "Read this supporting document and report who it is with, its date, its total, and in one sentence what the money was for. Use null for anything not stated. Do not include full account or tax ID numbers.",
      },
    ],
    schema: FactsSchema,
    maxTokens: 2000,
    scope,
  });
  const f = res.data;
  return {
    kind: f.kind,
    party: f.party,
    doc_date: iso(f.doc_date),
    total_cents: toCents(f.total),
    summary: f.summary,
    model: res.model,
  };
}

// ---------------------------------------------------------------- show settlements

const DEDUCTION_KINDS = [
  "agency_commission",
  "venue_costs",
  "production",
  "vat",
  "withholding",
  "merch_split",
  "vip_split",
  "other",
] as const satisfies readonly DeductionKind[];

const SettlementSchema = z.object({
  show_date: z.string().nullable().describe("YYYY-MM-DD"),
  venue: z.string().nullable(),
  city: z.string().nullable(),
  region: z.string().nullable().describe("State, province or country."),
  promoter: z.string().nullable(),
  currency: z.string().describe("ISO code, e.g. USD"),
  gross_guarantee: z.string().nullable(),
  overage: z.string().nullable().describe("Percentage overage or bonus above the guarantee, or null if none."),
  deductions: z.array(z.object({ label: z.string(), kind: z.enum(DEDUCTION_KINDS), amount: z.string() })),
  net_printed: z.string().nullable().describe("The net due to artist exactly as printed on the settlement."),
  withholding_jurisdiction: z.string().nullable().describe("If tax was withheld: the state or country."),
  notes: z.string(),
});

export interface ExtractedSettlement {
  show_date: ISODate | null;
  venue: string | null;
  city: string | null;
  region: string | null;
  promoter: string | null;
  currency: string;
  gross_guarantee_cents: number;
  overage_cents: number;
  deductions: Deduction[];
  /** Net as printed on the document. Compared with the computed net, never substituted for it. */
  net_printed_cents: number | null;
  withholding_jurisdiction: string | null;
  notes: string;
  model: string;
}

/** Settlement audit: itemize a show settlement so its net can be recomputed and tied to the bank. */
export async function extractSettlement(
  store: Store,
  pdfBase64: string,
  fileName: string,
  scope?: LlmScope,
): Promise<ExtractedSettlement> {
  const res = await callStructured(store, {
    task: "extract",
    tier: "deep",
    effort: "medium",
    system: [{ text: HOUSE_RULES }],
    content: [
      pdfBlock(pdfBase64, fileName),
      {
        type: "text",
        text: `This is a show settlement from a promoter or venue. Itemize it: the gross guarantee, any overage, and every deduction taken before the artist was paid (agency commission, venue costs, production, VAT, withholding tax, merch or VIP splits). Report the net due to artist exactly as printed.

Copy amounts digit for digit. List each deduction separately with its printed label; do not combine them. The application recomputes the net from your line items and compares it with the printed net and with the bank deposit, so an honest transcription matters more than making the numbers agree. If the document's own arithmetic does not add up, transcribe it as printed and say so in notes.`,
      },
    ],
    schema: SettlementSchema,
    maxTokens: 6000,
    scope,
  });
  const s = res.data;
  return {
    show_date: iso(s.show_date),
    venue: s.venue,
    city: s.city,
    region: s.region,
    promoter: s.promoter,
    currency: s.currency || "USD",
    gross_guarantee_cents: toCents(s.gross_guarantee) ?? 0,
    overage_cents: toCents(s.overage) ?? 0,
    deductions: s.deductions
      .map((d) => ({ label: d.label, kind: d.kind, amount_cents: Math.abs(toCents(d.amount) ?? 0) }))
      .filter((d) => d.amount_cents > 0),
    net_printed_cents: toCents(s.net_printed),
    withholding_jurisdiction: s.withholding_jurisdiction,
    notes: s.notes,
    model: res.model,
  };
}
