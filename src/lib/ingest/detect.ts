/**
 * Guess the document type from the file name and, for text files, the first
 * rows. Used only to prefill the upload form: the uploader always confirms the
 * type. Pure and dependency free so the client can import it.
 */

import type { DocType } from "@/lib/db/types";

export interface Detection {
  doc_type: DocType;
  confidence: "high" | "medium" | "low";
  /** Why this type was suggested, shown under the picker. */
  reason: string;
  /** Four digit groups found in the file name or the head of the file, to prefill the account by its last 4. */
  mask_hints: string[];
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9&]+/g, " ").trim();

/**
 * Last-4 account identifiers that the title rows of a text file state outright:
 * "(4471)", "ending in 4471", "...4471", "x4471". Only the first 8 rows are read.
 * Transaction rows are left out: they often name other accounts ("AUTOPAY ...2055").
 */
export function statedAccountMasks(head: string): string[] {
  const found = new Set<string>();
  const top = head.split(/\r?\n/).slice(0, 8).join("\n");
  for (const m of top.matchAll(/(?:\((\d{4})\)|ending(?: in)?\s+(\d{4})\b|(?:\.{3}|[x*]{1,12})(\d{4})\b)/gi)) {
    const digits = m[1] ?? m[2] ?? m[3];
    if (digits) found.add(digits);
  }
  return [...found];
}

function maskHints(fileName: string, head: string): string[] {
  const found = new Set<string>();
  for (const m of fileName.matchAll(/(?:^|[^0-9])(\d{4})(?![0-9])/g)) {
    const digits = m[1];
    const n = Number(digits);
    // Skip values that read as a year.
    if (n >= 1990 && n <= 2100) continue;
    found.add(digits);
  }
  for (const digits of statedAccountMasks(head)) found.add(digits);
  return [...found];
}

const CARD_WORDS = /\b(card|visa|amex|american express|mastercard|credit card|cc)\b/;

function fromContent(head: string, name: string): Omit<Detection, "mask_hints"> | null {
  const lines = head
    .split(/\r?\n/)
    .slice(0, 40)
    .map((l) => norm(l));
  const text = lines.join("\n");
  const has = (re: RegExp) => re.test(text);

  if (has(/\btransaction detail by account\b/)) {
    return { doc_type: "qbo_transaction_detail", confidence: "high", reason: 'The file is titled "Transaction Detail by Account".' };
  }
  if (has(/\btransaction list by date\b/)) {
    return { doc_type: "qbo_transaction_list", confidence: "high", reason: 'The file is titled "Transaction List by Date".' };
  }
  if (has(/\bprofit (and|&) loss\b/) || has(/\bincome statement\b/)) {
    return { doc_type: "qbo_pnl", confidence: "high", reason: 'The file is titled "Profit and Loss".' };
  }
  if (has(/\bbalance sheet\b/)) {
    return { doc_type: "qbo_balance_sheet", confidence: "high", reason: 'The file is titled "Balance Sheet".' };
  }
  if (has(/\baccount list\b/) || has(/\bchart of accounts\b/)) {
    return { doc_type: "qbo_account_list", confidence: "high", reason: 'The file is titled "Account List".' };
  }

  for (const line of lines) {
    const cells = ` ${line} `;
    const col = (re: RegExp) => re.test(cells);
    if (col(/ transaction type /) && col(/ split /) && col(/ date /)) {
      return {
        doc_type: col(/ account /) && !col(/ balance /) ? "qbo_transaction_list" : "qbo_transaction_detail",
        confidence: "medium",
        reason: "The columns match a QBO transaction report (Transaction Type, Split).",
      };
    }
    if (col(/ detail type /) && col(/ type /)) {
      return { doc_type: "qbo_account_list", confidence: "medium", reason: "The columns match a QBO Account List (Type, Detail Type)." };
    }
    const hasDate = col(/ (posting |posted |post |transaction |trans )?date /);
    const hasAmount = col(/ amount /) || (col(/ (debit|debits|withdrawal|withdrawals) /) && col(/ (credit|credits|deposit|deposits) /));
    const hasText = col(/ (description|memo|details|payee) /);
    if (hasDate && hasAmount && hasText) {
      const card = CARD_WORDS.test(norm(name));
      return {
        doc_type: card ? "card_statement" : "bank_statement",
        confidence: "medium",
        reason: card
          ? "The columns match a statement download and the file name mentions a card."
          : "The columns match a bank statement download (Date, Description, Amount).",
      };
    }
  }
  return null;
}

function fromName(name: string): Omit<Detection, "mask_hints"> {
  const n = norm(name.replace(/\.[a-z0-9]+$/i, "").replace(/[_-]+/g, " "));
  const ext = (name.toLowerCase().split(".").pop() ?? "").trim();
  const by = (doc_type: DocType, confidence: Detection["confidence"], reason: string) => ({ doc_type, confidence, reason });

  if (/\btransaction detail\b/.test(n)) return by("qbo_transaction_detail", "medium", "The file name mentions Transaction Detail.");
  if (/\btransaction list\b/.test(n)) return by("qbo_transaction_list", "medium", "The file name mentions Transaction List.");
  if (/\b(profit (and|&) loss|p&l|pnl|p l)\b/.test(n)) return by("qbo_pnl", "medium", "The file name mentions Profit and Loss.");
  if (/\bbalance sheet\b/.test(n)) return by("qbo_balance_sheet", "medium", "The file name mentions Balance Sheet.");
  if (/\b(account list|chart of accounts|coa)\b/.test(n)) return by("qbo_account_list", "medium", "The file name mentions the account list.");
  if (/\bsettlement\b/.test(n)) return by("settlement", "medium", "The file name mentions a settlement.");
  if (/\b(wire|swift|remittance)\b/.test(n)) return by("wire_confirmation", "medium", "The file name mentions a wire.");
  if (/\b(loan|amortization|amortisation|promissory)\b/.test(n)) return by("loan_schedule", "medium", "The file name mentions a loan.");
  if (/\b(invoice|inv|bill|receipt)\b/.test(n)) return by("invoice", "medium", "The file name mentions an invoice or receipt.");
  if (/\b(answers|responses|reply|replies)\b/.test(n)) return by("client_answers", "medium", "The file name mentions client answers.");
  if (/\b(screenshot|screen shot|screen capture)\b/.test(n) || ["png", "jpg", "jpeg", "gif", "webp", "heic"].includes(ext)) {
    return by("screenshot", ext === "png" || /screen/.test(n) ? "medium" : "low", "The file is an image.");
  }
  if (/\b(statement|stmt|estatement)\b/.test(n) || /\b(checking|savings)\b/.test(n)) {
    return CARD_WORDS.test(n)
      ? by("card_statement", "medium", "The file name mentions a card statement.")
      : by("bank_statement", "medium", "The file name mentions a statement.");
  }
  if (CARD_WORDS.test(n) && (ext === "pdf" || ext === "csv")) return by("card_statement", "low", "The file name mentions a card.");
  return by("other", "low", "Nothing in the file name or content identifies the type. Pick it by hand.");
}

/**
 * @param fileName the uploaded file's name
 * @param head     the first few thousand characters of a text file, or "" for binary files
 */
export function detectDocType(fileName: string, head = ""): Detection {
  const mask_hints = maskHints(fileName, head);
  const content = head ? fromContent(head, fileName) : null;
  if (content) return { ...content, mask_hints };
  return { ...fromName(fileName), mask_hints };
}

/** A period (YYYY-MM) named in a file name such as "statement_2026-11.csv" or "Nov 2026". Null when none is clear. */
export function detectPeriod(fileName: string): string | null {
  const iso = /(20\d{2})[-_.](0[1-9]|1[0-2])(?![0-9])/.exec(fileName);
  if (iso) return `${iso[1]}-${iso[2]}`;
  const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const named = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s_.-]*(20\d{2})\b/i.exec(fileName);
  if (named) return `${named[2]}-${String(months.indexOf(named[1].toLowerCase()) + 1).padStart(2, "0")}`;
  return null;
}
