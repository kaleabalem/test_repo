/**
 * Document type facts shared by the upload form, the route and the pipeline.
 * Pure and dependency free so client components can import it.
 */

import type { DocType } from "@/lib/db/types";

/**
 * Largest accepted upload. 10 MB by default. next.config.ts sets NEXT_PUBLIC_MAX_UPLOAD_MB to 4
 * on Vercel, which refuses larger request bodies before they reach the app.
 */
const configuredMb = Math.floor(Number(process.env.NEXT_PUBLIC_MAX_UPLOAD_MB));
const uploadMb = configuredMb >= 1 && configuredMb <= 10 ? configuredMb : 10;

export const MAX_UPLOAD_BYTES = uploadMb * 1024 * 1024;
export const MAX_UPLOAD_LABEL = `${uploadMb} MB`;

export const DOC_TYPE_LABEL: Record<DocType, string> = {
  bank_statement: "Bank statement",
  card_statement: "Card statement",
  qbo_transaction_detail: "QBO Transaction Detail by Account",
  qbo_transaction_list: "QBO Transaction List by Date",
  qbo_pnl: "QBO Profit and Loss",
  qbo_balance_sheet: "QBO Balance Sheet",
  qbo_account_list: "QBO Account List",
  settlement: "Show settlement",
  invoice: "Invoice",
  loan_schedule: "Loan schedule",
  wire_confirmation: "Wire confirmation",
  client_answers: "Client answers",
  screenshot: "Screenshot",
  other: "Other supporting document",
};

export const DOC_TYPE_SHORT: Record<DocType, string> = {
  bank_statement: "Bank statement",
  card_statement: "Card statement",
  qbo_transaction_detail: "QBO register detail",
  qbo_transaction_list: "QBO transaction list",
  qbo_pnl: "QBO P&L",
  qbo_balance_sheet: "QBO balance sheet",
  qbo_account_list: "QBO account list",
  settlement: "Settlement",
  invoice: "Invoice",
  loan_schedule: "Loan schedule",
  wire_confirmation: "Wire confirmation",
  client_answers: "Client answers",
  screenshot: "Screenshot",
  other: "Other",
};

/** Upload form order: the files a close needs first. */
export const DOC_TYPE_ORDER: DocType[] = [
  "bank_statement",
  "card_statement",
  "qbo_transaction_detail",
  "qbo_transaction_list",
  "qbo_pnl",
  "qbo_balance_sheet",
  "qbo_account_list",
  "invoice",
  "settlement",
  "wire_confirmation",
  "loan_schedule",
  "client_answers",
  "screenshot",
  "other",
];

export const isStatementType = (t: DocType): boolean => t === "bank_statement" || t === "card_statement";
export const isRegisterType = (t: DocType): boolean => t === "qbo_transaction_detail" || t === "qbo_transaction_list";
export const isReportType = (t: DocType): boolean => t === "qbo_pnl" || t === "qbo_balance_sheet";
export const isQboType = (t: DocType): boolean => isRegisterType(t) || isReportType(t) || t === "qbo_account_list";
export const isSupportingType = (t: DocType): boolean => !isStatementType(t) && !isQboType(t);

/** Statements and QBO register exports belong to one account. */
export const needsAccount = (t: DocType): boolean => isStatementType(t) || isRegisterType(t);
/** Everything that feeds a month needs the month. The account list is not tied to one. */
export const needsPeriod = (t: DocType): boolean => isStatementType(t) || isRegisterType(t) || isReportType(t);

export type FileKind = "csv" | "pdf" | "image" | "other";

export function fileKind(fileName: string, mime = ""): FileKind {
  const ext = fileName.toLowerCase().split(".").pop() ?? "";
  if (ext === "pdf" || mime === "application/pdf") return "pdf";
  if (["csv", "tsv", "txt"].includes(ext) || mime === "text/csv" || mime === "text/tab-separated-values") return "csv";
  if (["png", "jpg", "jpeg", "gif", "webp", "heic", "tif", "tiff", "bmp"].includes(ext) || mime.startsWith("image/")) return "image";
  return "other";
}

/** The file kinds each document type can be read from. Supporting documents accept anything. */
export function acceptedKinds(t: DocType): FileKind[] {
  if (isStatementType(t)) return ["csv", "pdf"];
  if (isQboType(t)) return ["csv"];
  return ["csv", "pdf", "image", "other"];
}

export function mimeFor(fileName: string, given = ""): string {
  if (given && given !== "application/octet-stream") return given;
  const ext = fileName.toLowerCase().split(".").pop() ?? "";
  const map: Record<string, string> = {
    pdf: "application/pdf",
    csv: "text/csv",
    tsv: "text/tab-separated-values",
    txt: "text/plain",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    xls: "application/vnd.ms-excel",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  };
  return map[ext] ?? "application/octet-stream";
}

/** A file name that is safe inside a storage path. Keeps letters, digits, dot, dash and underscore. */
export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "file";
  const cleaned = base
    .normalize("NFKD")
    .replace(/[^\w.-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|-+$/g, "");
  return (cleaned || "file").slice(0, 120);
}
