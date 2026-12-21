/**
 * Document type facts shared by the upload form, the route and the pipeline.
 * Pure and dependency free so client components can import it.
 */

import type { DocType } from "@/lib/db/types";

/**
 * Largest upload that goes through the app. 10 MB by default. next.config.ts sets
 * NEXT_PUBLIC_MAX_UPLOAD_MB to 4 on Vercel, which refuses larger request bodies before they
 * reach the app.
 */
const configuredMb = Math.floor(Number(process.env.NEXT_PUBLIC_MAX_UPLOAD_MB));
const uploadMb = configuredMb >= 1 && configuredMb <= 10 ? configuredMb : 10;

export const MAX_UPLOAD_BYTES = uploadMb * 1024 * 1024;
export const MAX_UPLOAD_LABEL = `${uploadMb} MB`;

/**
 * Largest file when the browser sends it straight to private storage (sign-in mode). The request
 * to the app then carries only the file's location, so the host's request body limit does not
 * apply. 20 MB keeps a PDF inside the size Claude accepts in one request.
 */
export const DIRECT_UPLOAD_BYTES = 20 * 1024 * 1024;
export const DIRECT_UPLOAD_LABEL = "20 MB";

/** The limit that applies: direct to storage in sign-in mode, through the app otherwise. */
export function uploadLimit(direct: boolean): { bytes: number; label: string } {
  return direct ? { bytes: DIRECT_UPLOAD_BYTES, label: DIRECT_UPLOAD_LABEL } : { bytes: MAX_UPLOAD_BYTES, label: MAX_UPLOAD_LABEL };
}

/** Private storage bucket for every file. */
export const STORAGE_BUCKET = "documents";

/** Files in transit sit at incoming/<user id>/<random id>/<file name> until the app has filed them. */
export const STAGED_FOLDER = "incoming";

/** True when the path is a file this user staged: their own folder, one random id, one file name. */
export function isOwnStagedPath(path: string, userId: string): boolean {
  const parts = path.split("/");
  if (parts.length !== 4 || parts[0] !== STAGED_FOLDER || parts[1] !== userId) return false;
  return /^[0-9a-f-]{36}$/i.test(parts[2]) && /^[A-Za-z0-9._-]{1,120}$/.test(parts[3]) && !parts[3].startsWith(".");
}

/** A storage-safe name for the staged copy. The real file name travels with the request. */
export function stagedFileName(name: string): string {
  const safe = name.normalize("NFKD").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+/, "").slice(-100);
  return safe || "file";
}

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
