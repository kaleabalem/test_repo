import "server-only";

import { Document, Font, Page, StyleSheet, Text, View, renderToBuffer } from "@react-pdf/renderer";

import type { ISODate, PackageSections, Period } from "@/lib/db/types";
import {
  balanceSheetRows,
  combinedBalanceSheetRows,
  combinedPnlRows,
  longDate,
  monthEndLabel,
  pnlRows,
  projectPnlRows,
  type BalanceSheet,
  type CashSummary,
  type CombinedPrintRow,
  type CombinedView,
  type Pnl,
  type ProjectPnl,
  type StatementRow,
  workingCapitalRows,
} from "@/lib/engine/reports";
import { addMonths, clientSafe, formatMoney, formatUsd, periodLabel, plural } from "@/lib/format";

/**
 * The monthly financial package as a PDF. Client-facing, so:
 *   - every figure is passed in already computed from report_lines (this file adds nothing up),
 *   - all text goes through `clientSafe` (identifiers masked to the last four, no em dashes),
 *   - negatives print in parentheses and figures are right-aligned,
 *   - the built-in Helvetica family is used, so nothing is downloaded at render time.
 */

export interface PackagePdfData {
  practiceName: string;
  /** The entity's legal name, or the client's name for a Combined View. */
  title: string;
  /** Set for a Combined View: which entities are in it and that intercompany lines are eliminated. */
  scopeNote: string | null;
  period: Period;
  /** The date printed as "Prepared". */
  preparedOn: ISODate;
  basis: "cash" | "accrual" | null;
  /** True when the package goes out before every included account is reconciled. */
  preliminary: boolean;
  preliminaryNote: string | null;
  commentary: string[];
  sections: PackageSections;
  pnl: Pnl;
  balanceSheet: BalanceSheet;
  projectPnl: ProjectPnl;
  cash: CashSummary;
  /** Null for a single entity. */
  combined: CombinedView | null;
  /** Open client questions: how many and the total they are about. No question text, no internal notes. */
  openItems: { count: number; total_cents: number };
}

const INK = "#0F172A";
const MUTED = "#64748B";
const RULE = "#CBD5E1";
const TINT = "#F1F5F9";
const OK = "#047857";
const BAD = "#BE123C";
const MARGIN = 54;

// Whole words only: a formal statement does not break "reconciliation" across two lines.
Font.registerHyphenationCallback((word) => [word]);

const styles = StyleSheet.create({
  page: {
    paddingTop: MARGIN,
    paddingBottom: 66,
    paddingHorizontal: MARGIN,
    fontFamily: "Helvetica",
    fontSize: 9,
    color: INK,
  },
  footer: {
    position: "absolute",
    left: MARGIN,
    right: MARGIN,
    bottom: 30,
    flexDirection: "row",
    justifyContent: "space-between",
    borderTopWidth: 0.5,
    borderTopColor: RULE,
    paddingTop: 6,
    fontSize: 7.5,
    color: MUTED,
  },
  practice: { fontSize: 8, letterSpacing: 1.6, color: MUTED, textTransform: "uppercase" },
  coverRule: { borderBottomWidth: 0.75, borderBottomColor: INK, marginTop: 8, marginBottom: 18 },
  entity: { fontFamily: "Helvetica-Bold", fontSize: 20, lineHeight: 1.2 },
  docTitle: { fontSize: 12, marginTop: 6 },
  docMeta: { fontSize: 9, color: MUTED, marginTop: 3 },
  preliminaryBox: {
    marginTop: 14,
    borderWidth: 0.75,
    borderColor: INK,
    paddingVertical: 6,
    paddingHorizontal: 9,
    flexDirection: "row",
    alignItems: "flex-start",
  },
  preliminaryTag: { fontFamily: "Helvetica-Bold", fontSize: 8.5, letterSpacing: 1.2, marginRight: 9 },
  h2Row: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-end",
    borderBottomWidth: 0.75,
    borderBottomColor: INK,
    paddingBottom: 4,
    marginBottom: 6,
  },
  h2: { fontFamily: "Helvetica-Bold", fontSize: 12 },
  h2Meta: { fontSize: 8.5, color: MUTED },
  h3: { fontFamily: "Helvetica-Bold", fontSize: 9.5, marginTop: 12, marginBottom: 3 },
  bulletRow: { flexDirection: "row", marginBottom: 7 },
  bulletDot: { width: 3.5, height: 3.5, borderRadius: 1.75, backgroundColor: INK, marginTop: 4.5, marginRight: 9 },
  bulletText: { flex: 1, fontSize: 10, lineHeight: 1.45 },
  note: { fontSize: 8, color: MUTED, marginTop: 6, lineHeight: 1.35 },
  callout: { borderWidth: 0.75, borderColor: INK, padding: 10, marginTop: 6 },
  calloutTitle: { fontFamily: "Helvetica-Bold", fontSize: 10, marginBottom: 3 },
  row: { flexDirection: "row", alignItems: "flex-end" },
  label: { flex: 1, paddingRight: 8 },
});

/**
 * Text for the PDF: masked, dash-free, and limited to what the built-in
 * Helvetica can draw (Windows Latin 1). Typographic quotes and ellipses become
 * their plain forms. A character outside that set prints as "?".
 */
function pdfText(value: string): string {
  return clientSafe(value)
    .replace(/[\u2018\u2019\u201A]/g, "'")
    .replace(/[\u201C\u201D\u201E]/g, '"')
    .replace(/\u2026/g, "...")
    .replace(/[\u00A0\u2000-\u200B\u202F]/g, " ")
    .replace(/\u2022/g, "*")
    .replace(/[^\x09\x0A\x20-\x7E\u00A1-\u00FF]/g, "?");
}

type Cell = number | string | null;
type RowKind = StatementRow["kind"];

/** One right-aligned figure. Positive numbers get the width of a closing parenthesis, so digits line up with negatives. */
function Figure({ value, width, size, bold, dollar, color }: { value: Cell; width: number; size: number; bold?: boolean; dollar?: boolean; color?: string }) {
  const text = typeof value === "string" ? value : value === null ? "" : dollar ? formatUsd(value) : formatMoney(value);
  const pad = typeof value === "number" && value < 0 ? 0 : size * 0.333;
  return (
    <Text
      style={{
        width,
        textAlign: "right",
        paddingRight: pad,
        fontSize: size,
        fontFamily: bold ? "Helvetica-Bold" : "Helvetica",
        ...(color ? { color } : {}),
      }}
    >
      {text}
    </Text>
  );
}

function HeaderRow({ columns, width, size }: { columns: string[]; width: number; size: number }) {
  return (
    <View style={[styles.row, { borderBottomWidth: 0.5, borderBottomColor: RULE, paddingBottom: 3 }]} wrap={false}>
      <Text style={styles.label}> </Text>
      {columns.map((c, i) => (
        <Text
          key={i}
          style={{ width, textAlign: "right", paddingRight: size * 0.333, fontSize: size - 1, fontFamily: "Helvetica-Bold", color: MUTED }}
        >
          {pdfText(c)}
        </Text>
      ))}
    </View>
  );
}

function TableRow({ kind, label, cells, width, size }: { kind: RowKind; label: string; cells: Cell[]; width: number; size: number }) {
  const bold = kind !== "account";
  const dollar = kind === "total" || kind === "grand_total";
  const box =
    kind === "section"
      ? { marginTop: 9, marginBottom: 1 }
      : kind === "account"
        ? { paddingVertical: 1.6 }
        : kind === "subtotal"
          ? { borderTopWidth: 0.5, borderTopColor: RULE, paddingTop: 3, paddingBottom: 2, marginTop: 1 }
          : kind === "total"
            ? { borderTopWidth: 0.5, borderTopColor: INK, backgroundColor: TINT, paddingVertical: 4, marginTop: 5 }
            : { borderTopWidth: 0.75, borderTopColor: INK, borderBottomWidth: 0.75, borderBottomColor: INK, paddingVertical: 4, marginTop: 7 };
  return (
    <View wrap={false}>
      <View style={[styles.row, box]}>
        <Text
          style={[
            styles.label,
            { fontSize: size, fontFamily: bold ? "Helvetica-Bold" : "Helvetica", paddingLeft: kind === "account" ? 10 : kind === "section" ? 0 : 2 },
          ]}
        >
          {pdfText(label)}
        </Text>
        {kind === "section" ? null : cells.map((v, i) => <Figure key={i} value={v} width={width} size={size} bold={bold} dollar={dollar} />)}
      </View>
      {/* The second line of the double rule under a final total. */}
      {kind === "grand_total" ? <View style={{ borderBottomWidth: 0.75, borderBottomColor: INK, height: 2 }} /> : null}
    </View>
  );
}

/** The space under a section. It sits below, not above, so a section that starts a page starts at the top margin. */
const SECTION_GAP = { marginBottom: 22 };

function SectionTitle({ title, meta }: { title: string; meta?: string }) {
  return (
    <View style={styles.h2Row} minPresenceAhead={70} wrap={false}>
      <Text style={styles.h2}>{title}</Text>
      {meta ? <Text style={styles.h2Meta}>{pdfText(meta)}</Text> : null}
    </View>
  );
}

function Missing({ children }: { children: string }) {
  return <Text style={{ fontSize: 9.5, color: MUTED, marginTop: 4 }}>{children}</Text>;
}

function Footer({ data }: { data: PackagePdfData }) {
  const left = `${data.title} | ${periodLabel(data.period, { long: true })} financial package${data.preliminary ? " | Preliminary" : ""}`;
  return (
    <View style={styles.footer} fixed>
      <Text>{pdfText(left)}</Text>
      <Text render={({ pageNumber, totalPages }) => `Page ${pageNumber} of ${totalPages}`} />
    </View>
  );
}

function Cover({ data }: { data: PackagePdfData }) {
  const meta = [`Prepared ${longDate(data.preparedOn)}`, data.basis ? `${data.basis === "cash" ? "Cash" : "Accrual"} basis` : null]
    .filter(Boolean)
    .join("   |   ");
  return (
    <View>
      <Text style={styles.practice}>{pdfText(data.practiceName)}</Text>
      <View style={styles.coverRule} />
      <Text style={styles.entity}>{pdfText(data.title)}</Text>
      <Text style={styles.docTitle}>{data.combined ? "Monthly financial package: Combined View" : "Monthly financial package"}</Text>
      <Text style={styles.docMeta}>{periodLabel(data.period, { long: true })}</Text>
      <Text style={styles.docMeta}>{meta}</Text>
      {data.scopeNote ? <Text style={[styles.docMeta, { marginTop: 6 }]}>{pdfText(data.scopeNote)}</Text> : null}
      {data.preliminary ? (
        <View style={styles.preliminaryBox}>
          <Text style={styles.preliminaryTag}>PRELIMINARY</Text>
          <Text style={{ flex: 1, fontSize: 8.5 }}>
            {pdfText(data.preliminaryNote ?? "These figures are preliminary and may change once every account is reconciled.")}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function Commentary({ bullets }: { bullets: string[] }) {
  return (
    <View style={{ marginTop: 26 }}>
      <View style={styles.h2Row}>
        <Text style={styles.h2}>Executive commentary</Text>
      </View>
      {bullets.length === 0 ? (
        <Missing>No commentary has been written for this package.</Missing>
      ) : (
        <View style={{ marginTop: 4 }}>
          {bullets.map((b, i) => (
            <View key={i} style={styles.bulletRow} wrap={false}>
              <View style={styles.bulletDot} />
              <Text style={styles.bulletText}>{pdfText(b)}</Text>
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

const COL = 92;

function PnlSection({ data }: { data: PackagePdfData }) {
  const { pnl, period } = data;
  const month = periodLabel(period, { long: true });
  return (
    <View break style={SECTION_GAP}>
      <SectionTitle title="Profit and Loss" meta={`${month} and year to date`} />
      {!pnl.has_data ? (
        <Missing>{`No Profit and Loss was uploaded for ${month}.`}</Missing>
      ) : (
        <View>
          <HeaderRow columns={[periodLabel(period), "Year to date"]} width={COL} size={9} />
          {pnlRows(pnl).map((r, i) => (
            <TableRow
              key={i}
              kind={r.kind}
              label={r.label}
              cells={[r.month_cents, r.kind === "section" ? null : (r.ytd_cents ?? "n/a")]}
              width={COL}
              size={9}
            />
          ))}
          {!pnl.has_ytd ? <Text style={styles.note}>n/a: the export for this month did not carry a year to date figure for that line.</Text> : null}
        </View>
      )}
    </View>
  );
}

function BalanceCheck({ difference }: { difference: number }) {
  return (
    <View style={[styles.row, { marginTop: 10 }]} wrap={false}>
      <Text style={[styles.label, { fontSize: 8.5, color: difference === 0 ? MUTED : BAD }]}>
        {difference === 0
          ? "Check: total assets less total liabilities and equity"
          : "Out of balance: total assets less total liabilities and equity"}
      </Text>
      <Figure value={difference} width={COL} size={8.5} bold dollar color={difference === 0 ? OK : BAD} />
    </View>
  );
}

function BalanceSheetSection({ data }: { data: PackagePdfData }) {
  const { balanceSheet: bs, period } = data;
  return (
    <View break style={SECTION_GAP}>
      <SectionTitle title="Balance Sheet" meta={`As of ${monthEndLabel(period)}`} />
      {!bs.has_data ? (
        <Missing>{`No Balance Sheet was uploaded for ${periodLabel(period, { long: true })}.`}</Missing>
      ) : (
        <View>
          <HeaderRow columns={[monthEndLabel(period)]} width={COL + 20} size={9} />
          {balanceSheetRows(bs).map((r, i) => (
            <TableRow key={i} kind={r.kind} label={r.label} cells={[r.month_cents]} width={COL + 20} size={9} />
          ))}
          <BalanceCheck difference={bs.difference_cents} />
        </View>
      )}
    </View>
  );
}

/** At most this many figure columns per table on a portrait page. */
const PROJECT_COLS = 5;

function ProjectSection({ data, lead }: { data: PackagePdfData; lead?: boolean }) {
  const p = data.projectPnl;
  const month = periodLabel(data.period, { long: true });
  const rows = projectPnlRows(p);
  // Each column is a project. A Total column follows when there is more than one.
  const columns = [...p.projects.map((name, i) => ({ name, at: i })), ...(p.projects.length > 1 ? [{ name: "Total", at: -1 }] : [])];
  const chunks: (typeof columns)[] = [];
  for (let i = 0; i < columns.length; i += PROJECT_COLS) chunks.push(columns.slice(i, i + PROJECT_COLS));
  const width = Math.min(COL, (612 - MARGIN * 2 - 170) / Math.min(columns.length || 1, PROJECT_COLS));
  return (
    <View break={!lead} style={SECTION_GAP}>
      <SectionTitle title="Project and Tour Profit and Loss" meta={month} />
      {!p.has_data ? (
        <Missing>{`No Profit and Loss line carries a project or tour tag for ${month}.`}</Missing>
      ) : (
        <View>
          {chunks.map((chunk, c) => (
            <View key={c} style={c > 0 ? { marginTop: 16 } : {}}>
              <HeaderRow columns={chunk.map((col) => col.name)} width={width} size={8.5} />
              {rows.map((r, i) => (
                <TableRow
                  key={i}
                  kind={r.kind}
                  label={r.label}
                  cells={chunk.map((col) => (r.by_project === null ? null : col.at === -1 ? r.total_cents : r.by_project[col.at]))}
                  width={width}
                  size={8.5}
                />
              ))}
            </View>
          ))}
          {p.untagged.lines > 0 ? (
            <Text style={styles.note}>
              {`${plural(p.untagged.lines, "line")} on the Profit and Loss ${p.untagged.lines === 1 ? "carries" : "carry"} no project tag and ${
                p.untagged.lines === 1 ? "is" : "are"
              } not part of this breakdown. Net of those lines: ${formatUsd(p.untagged.net_income_cents)}.`}
            </Text>
          ) : null}
        </View>
      )}
    </View>
  );
}

function CashSection({ data }: { data: PackagePdfData }) {
  const { cash, period } = data;
  const month = periodLabel(period, { long: true });
  const width = 86;
  const headers = [periodLabel(period), periodLabel(addMonths(period, -1)), "Change"];
  const change = (now: number | null, prior: number | null): Cell => (now !== null && prior !== null ? now - prior : "n/a");
  const prior = (v: number | null): Cell => v ?? "n/a";
  return (
    // Kept together on one page unless the lists of accounts are long enough to need the room.
    <View wrap={cash.cash_accounts.length + cash.other_current_assets.length + cash.current_liability_lines.length > 18} style={SECTION_GAP}>
      <SectionTitle title="Cash and Working Capital" meta={`As of ${monthEndLabel(period)}`} />
      {!cash.has_data ? (
        <Missing>{`No Balance Sheet was uploaded for ${month}, so there is no cash or working capital figure to report.`}</Missing>
      ) : (
        <View>
          <Text style={[styles.h3, { marginTop: 4 }]}>Cash in bank</Text>
          {cash.cash_cents === null ? (
            <Missing>No bank account was identified on the balance sheet.</Missing>
          ) : (
            <View>
              <HeaderRow columns={headers} width={width} size={8.5} />
              {cash.cash_accounts.map((a, i) => (
                <TableRow key={i} kind="account" label={a.name} cells={[a.cents, prior(a.prior_cents), change(a.cents, a.prior_cents)]} width={width} size={8.5} />
              ))}
              <TableRow
                kind="total"
                label="Total cash"
                cells={[cash.cash_cents, prior(cash.prior_cash_cents), change(cash.cash_cents, cash.prior_cash_cents)]}
                width={width}
                size={8.5}
              />
            </View>
          )}
          <Text style={styles.h3}>Working capital</Text>
          <HeaderRow columns={headers} width={width} size={8.5} />
          {workingCapitalRows(cash).map((r, i) => (
            <TableRow key={i} kind={r.kind} label={r.label} cells={[r.cents, prior(r.prior_cents), change(r.cents, r.prior_cents)]} width={width} size={8.5} />
          ))}
          <Text style={styles.note}>Fixed assets, long term debt and equity are not part of working capital.</Text>
          {cash.prior_only.length > 0 ? (
            <Text style={styles.note}>
              {`In the ${periodLabel(addMonths(period, -1))} totals but not on this month's balance sheet: ${cash.prior_only
                .map((l) => `${pdfText(l.name)} ${formatMoney(l.cents)}`)
                .join(", ")}.`}
            </Text>
          ) : null}
          {!cash.has_prior ? <Text style={styles.note}>n/a: no balance sheet is on file for the prior month end.</Text> : null}
        </View>
      )}
    </View>
  );
}

function OpenItemsSection({ data }: { data: PackagePdfData }) {
  const { count, total_cents } = data.openItems;
  return (
    <View wrap={false} style={SECTION_GAP}>
      <SectionTitle title="Open Items" meta="Action needed" />
      <View style={styles.callout}>
        {count === 0 ? (
          <View>
            <Text style={styles.calloutTitle}>Nothing is waiting on you.</Text>
            <Text>{`There are no open questions for ${periodLabel(data.period, { long: true })}.`}</Text>
          </View>
        ) : (
          <View>
            <Text style={styles.calloutTitle}>
              {`${plural(count, "open question")} ${count === 1 ? "needs" : "need"} your answer${
                total_cents !== 0 ? `, covering ${formatUsd(total_cents)} of transactions` : ""
              }.`}
            </Text>
            <Text>
              Each one is listed in the open items workbook. Until they are answered, the amounts involved stay unclassified and the figures in
              this package may change.
            </Text>
          </View>
        )}
      </View>
    </View>
  );
}

// ---------------------------------------------------------------- combined view (landscape)

const LANDSCAPE_WIDTH = 792 - MARGIN * 2;

function combinedColumns(entities: string[], ytd: boolean) {
  const columns = [...entities, "Eliminations", "Combined", ...(ytd ? ["Combined YTD"] : [])];
  return {
    columns,
    size: columns.length <= 6 ? 8.5 : columns.length <= 8 ? 7.5 : 6.5,
    width: Math.min(COL, (LANDSCAPE_WIDTH - 170) / columns.length),
  };
}

/** Title and column headings of a combined statement. Fixed, so a statement that runs to a second page keeps its headings. */
function CombinedHead({ title, meta, entities, ytd }: { title: string; meta: string; entities: string[]; ytd: boolean }) {
  const { columns, size, width } = combinedColumns(entities, ytd);
  return (
    <View fixed>
      <SectionTitle title={title} meta={meta} />
      <HeaderRow columns={columns} width={width} size={size} />
    </View>
  );
}

function CombinedTable({ rows, entities, ytd }: { rows: CombinedPrintRow[]; entities: string[]; ytd: boolean }) {
  const { size, width } = combinedColumns(entities, ytd);
  return (
    <View>
      {rows.map((r, i) => (
        <TableRow
          key={i}
          kind={r.kind}
          label={r.is_intercompany ? `${r.label} (intercompany)` : r.label}
          cells={
            r.amounts === null
              ? []
              : [...r.amounts.by_entity, r.amounts.eliminations_cents, r.amounts.combined_cents, ...(ytd ? [r.amounts.combined_ytd_cents ?? "n/a"] : [])]
          }
          width={width}
          size={size}
        />
      ))}
    </View>
  );
}

function CombinedNotes({ combined, missing }: { combined: CombinedView; missing: string[] }) {
  return (
    <View>
      <Text style={styles.note}>
        Each entity keeps its own column. The Eliminations column removes only the lines marked intercompany, and Combined is the sum of the
        entity columns and the eliminations.
      </Text>
      {missing.length > 0 ? (
        <Text style={[styles.note, { color: BAD }]}>{`No report was uploaded for: ${pdfText(missing.join(", "))}. That column is empty, not zero.`}</Text>
      ) : null}
      {combined.excluded.length > 0 ? (
        <Text style={styles.note}>{`Not part of this view: ${pdfText(combined.excluded.join(", "))}.`}</Text>
      ) : null}
    </View>
  );
}

function CombinedPages({ data, combined }: { data: PackagePdfData; combined: CombinedView }) {
  const month = periodLabel(data.period, { long: true });
  const names = combined.entities.map((e) => e.short_name);
  const check = combined.balance_sheet.difference;
  const { width, size } = combinedColumns(names, false);
  return (
    <>
      {data.sections.pnl ? (
        <Page size="LETTER" orientation="landscape" style={styles.page}>
          {!combined.pnl.has_data ? (
            <View>
              <SectionTitle title="Combined Profit and Loss" meta={`${month}, intercompany eliminated`} />
              <Missing>{`No Profit and Loss was uploaded for ${month}.`}</Missing>
            </View>
          ) : (
            <View>
              <CombinedHead
                title="Combined Profit and Loss"
                meta={`${month}, intercompany eliminated`}
                entities={names}
                ytd={combined.pnl.has_ytd}
              />
              <CombinedTable rows={combinedPnlRows(combined)} entities={names} ytd={combined.pnl.has_ytd} />
              <CombinedNotes combined={combined} missing={combined.missing_pnl} />
            </View>
          )}
          <Footer data={data} />
        </Page>
      ) : null}
      {data.sections.balance_sheet ? (
        <Page size="LETTER" orientation="landscape" style={styles.page}>
          {!combined.balance_sheet.has_data ? (
            <View>
              <SectionTitle title="Combined Balance Sheet" meta={`As of ${monthEndLabel(data.period)}, intercompany eliminated`} />
              <Missing>{`No Balance Sheet was uploaded for ${month}.`}</Missing>
            </View>
          ) : (
            <View>
              <CombinedHead
                title="Combined Balance Sheet"
                meta={`As of ${monthEndLabel(data.period)}, intercompany eliminated`}
                entities={names}
                ytd={false}
              />
              <CombinedTable rows={combinedBalanceSheetRows(combined)} entities={names} ytd={false} />
              <View style={[styles.row, { marginTop: 10 }]} wrap={false}>
                <Text style={[styles.label, { fontSize: size, color: check.combined_cents === 0 ? MUTED : BAD }]}>
                  {check.combined_cents === 0
                    ? "Check: total assets less total liabilities and equity"
                    : "Out of balance: total assets less total liabilities and equity"}
                </Text>
                {[...check.by_entity, check.eliminations_cents, check.combined_cents].map((v, i) => (
                  <Figure key={i} value={v} width={width} size={size} bold color={v === 0 ? OK : BAD} />
                ))}
              </View>
              {combined.balance_sheet.eliminations_difference_cents !== 0 ? (
                <Text style={[styles.note, { color: BAD }]}>
                  {`The intercompany balances do not offset: the eliminations leave ${formatUsd(
                    combined.balance_sheet.eliminations_difference_cents,
                  )}. Nothing has been added to close that difference.`}
                </Text>
              ) : null}
              <CombinedNotes combined={combined} missing={combined.missing_balance_sheet} />
            </View>
          )}
          <Footer data={data} />
        </Page>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------- document

function PackageDocument({ data }: { data: PackagePdfData }) {
  const { sections, combined } = data;
  const month = periodLabel(data.period, { long: true });
  // The sections after the statements. In a Combined View they start a page of their own, so the first one leads it.
  const tailKeys = (["project_pnl", "cash_summary", "open_items"] as const).filter((key) => sections[key]);
  const tail = (leadFirst: boolean) =>
    tailKeys.map((key, i) => {
      const lead = leadFirst && i === 0;
      if (key === "project_pnl") return <ProjectSection key={key} data={data} lead={lead} />;
      if (key === "cash_summary") return <CashSection key={key} data={data} />;
      return <OpenItemsSection key={key} data={data} />;
    });

  return (
    <Document
      title={pdfText(`${data.title}: ${month} financial package`)}
      author={pdfText(data.practiceName)}
      subject="Monthly financial package"
      creator="ZEMA Close"
      producer="ZEMA Close"
    >
      {combined ? (
        <>
          <Page size="LETTER" style={styles.page}>
            <Cover data={data} />
            <Commentary bullets={data.commentary} />
            <Footer data={data} />
          </Page>
          <CombinedPages data={data} combined={combined} />
          {tailKeys.length > 0 ? (
            <Page size="LETTER" style={styles.page}>
              {tail(true)}
              <Footer data={data} />
            </Page>
          ) : null}
        </>
      ) : (
        <Page size="LETTER" style={styles.page}>
          <Cover data={data} />
          <Commentary bullets={data.commentary} />
          {sections.pnl ? <PnlSection data={data} /> : null}
          {sections.balance_sheet ? <BalanceSheetSection data={data} /> : null}
          {tail(false)}
          <Footer data={data} />
        </Page>
      )}
    </Document>
  );
}

/** Render the package to PDF bytes. */
export async function renderPackagePdf(data: PackagePdfData): Promise<Uint8Array> {
  const buffer = await renderToBuffer(<PackageDocument data={data} />);
  return new Uint8Array(buffer);
}
