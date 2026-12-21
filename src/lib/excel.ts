import "server-only";

import ExcelJS from "exceljs";

import { clientSafe } from "@/lib/format";

/**
 * House workbook builder. Every export goes through here, so the formatting
 * standards hold everywhere:
 *   - Arial in every cell
 *   - negative numbers in parentheses: (1,234.56)
 *   - frozen header row and auto-fit columns
 *   - no em dashes, and identifiers masked to their last four digits
 */

export const FONT = "Arial";
export const MONEY_FORMAT = '#,##0.00_);(#,##0.00)';
export const INT_FORMAT = "#,##0_);(#,##0)";

export type CellValue = string | number | null | undefined;

export interface SheetColumn {
  key: string;
  header: string;
  /** money: integer cents, written as dollars. date: YYYY-MM-DD, written as M/D/YYYY text. */
  type?: "text" | "money" | "date" | "int";
  /** Fixed width in characters. Omit to auto-fit. */
  width?: number;
  /** Cap for auto-fit. Longer text wraps. */
  maxWidth?: number;
  /** Left empty and lightly shaded for someone to type in (e.g. Client Response). */
  input?: boolean;
}

export interface SheetRow {
  /** section: a category band. sub: an indented line under a numbered item. total: bold with a top rule. */
  kind?: "data" | "section" | "sub" | "total";
  values: Record<string, CellValue>;
}

export interface SheetSpec {
  /** Tab name. Excel limits this to 31 characters. */
  name: string;
  /** Bold title lines printed above the header row. */
  title?: string[];
  columns: SheetColumn[];
  rows: SheetRow[];
  /** Small italic notes printed under the table. */
  footnotes?: string[];
}

const INK = "FF0F172A";
const HEADER_FILL = "FF1E293B";
const SECTION_FILL = "FFF1F5F9";
const INPUT_FILL = "FFFFFBEB";
const RULE = "FFCBD5E1";

const thin = { style: "thin" as const, color: { argb: RULE } };

function usDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  return m ? `${Number(m[2])}/${Number(m[3])}/${m[1]}` : iso;
}

function sheetName(name: string): string {
  return clientSafe(name).replace(/[\\/?*[\]:]/g, " ").slice(0, 31);
}

export async function buildWorkbook(sheets: SheetSpec[], meta: { title: string; author?: string }): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  wb.creator = meta.author ?? "Zema Finance LLC";
  wb.title = clientSafe(meta.title);
  wb.created = new Date();

  for (const spec of sheets) {
    const titleLines = (spec.title ?? []).map(clientSafe);
    const headerRowNo = titleLines.length > 0 ? titleLines.length + 2 : 1;
    const ws = wb.addWorksheet(sheetName(spec.name), {
      views: [{ state: "frozen", ySplit: headerRowNo, showGridLines: false }],
      pageSetup: { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
    });
    const widths = spec.columns.map((c) => c.header.length + 2);

    titleLines.forEach((line, i) => {
      const cell = ws.getCell(i + 1, 1);
      cell.value = line;
      cell.font = { name: FONT, size: i === 0 ? 14 : 10, bold: i === 0, color: { argb: INK } };
    });

    const header = ws.getRow(headerRowNo);
    spec.columns.forEach((col, i) => {
      const cell = header.getCell(i + 1);
      cell.value = clientSafe(col.header);
      cell.font = { name: FONT, size: 10, bold: true, color: { argb: "FFFFFFFF" } };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: HEADER_FILL } };
      cell.alignment = {
        vertical: "middle",
        horizontal: col.type === "money" || col.type === "int" ? "right" : "left",
        wrapText: true,
      };
      cell.border = { top: thin, bottom: thin, left: thin, right: thin };
    });
    header.height = 22;

    spec.rows.forEach((row, r) => {
      const kind = row.kind ?? "data";
      const xl = ws.getRow(headerRowNo + 1 + r);
      spec.columns.forEach((col, i) => {
        const cell = xl.getCell(i + 1);
        const raw = row.values[col.key];
        const bold = kind === "section" || kind === "total";
        cell.font = { name: FONT, size: 10, bold, color: { argb: INK } };
        cell.border = { bottom: thin, left: thin, right: thin, ...(kind === "total" ? { top: { style: "medium", color: { argb: INK } } } : {}) };
        cell.alignment = { vertical: "top", wrapText: true, indent: kind === "sub" && i <= 1 ? 2 : 0 };
        if (kind === "section") cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: SECTION_FILL } };
        if (col.input && kind !== "section") cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: INPUT_FILL } };

        if (raw === null || raw === undefined || raw === "") return;
        if (col.type === "money" && typeof raw === "number") {
          cell.value = raw / 100;
          cell.numFmt = MONEY_FORMAT;
          cell.alignment = { vertical: "top", horizontal: "right" };
          widths[i] = Math.max(widths[i], Math.abs(raw / 100).toLocaleString("en-US", { minimumFractionDigits: 2 }).length + 4);
        } else if (col.type === "int" && typeof raw === "number") {
          cell.value = raw;
          cell.numFmt = INT_FORMAT;
          cell.alignment = { vertical: "top", horizontal: "right" };
          widths[i] = Math.max(widths[i], String(raw).length + 3);
        } else {
          const text = clientSafe(col.type === "date" ? usDate(String(raw)) : String(raw));
          cell.value = text;
          const longest = Math.max(...text.split("\n").map((l) => l.length));
          widths[i] = Math.max(widths[i], longest + 2);
        }
      });
    });

    const afterTable = headerRowNo + spec.rows.length + 2;
    (spec.footnotes ?? []).forEach((note, i) => {
      const cell = ws.getCell(afterTable + i, 1);
      cell.value = clientSafe(note);
      cell.font = { name: FONT, size: 9, italic: true, color: { argb: "FF475569" } };
    });

    spec.columns.forEach((col, i) => {
      const cap = col.maxWidth ?? (col.input ? 50 : 60);
      ws.getColumn(i + 1).width = col.width ?? Math.min(Math.max(widths[i], col.input ? 40 : 8), cap);
    });
    if (spec.rows.length > 0) {
      ws.autoFilter = {
        from: { row: headerRowNo, column: 1 },
        to: { row: headerRowNo, column: spec.columns.length },
      };
    }
  }

  const buf = await wb.xlsx.writeBuffer();
  return new Uint8Array(buf as ArrayBuffer);
}

export interface ParsedSheet {
  name: string;
  /** Every row as displayed text, in order. Empty cells are "". */
  rows: string[][];
}

function cellText(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "object") {
    if ("richText" in value) return value.richText.map((t) => t.text).join("");
    if ("result" in value) return cellText(value.result as ExcelJS.CellValue);
    if ("text" in value) return String(value.text);
    if ("error" in value) return "";
  }
  return String(value);
}

/** Read an .xlsx into plain text rows. Used to import a client's answers. */
export async function readWorkbook(bytes: Uint8Array): Promise<ParsedSheet[]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  const out: ParsedSheet[] = [];
  wb.eachSheet((ws) => {
    const rows: string[][] = [];
    ws.eachRow({ includeEmpty: true }, (row) => {
      const cells: string[] = [];
      for (let c = 1; c <= ws.columnCount; c++) cells.push(cellText(row.getCell(c).value).trim());
      rows.push(cells);
    });
    out.push({ name: ws.name, rows });
  });
  return out;
}

export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
