import { describe, expect, it } from "vitest";

import type { Account, AccountPeriod, DocumentRow, Entity, Job } from "@/lib/db/types";
import { hasEmDash } from "@/lib/format";
import { buildDemoDataset } from "@/lib/seed/demo";

import { attention, buildChecklist, buildDocViews, formatSize, isPeriod, matchesType, type DocViewInput } from "./model";

const TODAY = "2026-12-21";
const P = "2026-11";
const ds = buildDemoDataset(TODAY);
const entityById = new Map(ds.entities.map((e) => [e.id, e]));
const accountById = new Map(ds.accounts.map((a) => [a.id, a]));
const entityNamed = (name: string): Entity => ds.entities.find((e) => e.name === name)!;
const accountNamed = (entity: Entity, name: string): Account => ds.accounts.find((a) => a.entity_id === entity.id && a.name === name)!;
const included = ds.accounts.filter((a) => a.is_active && !a.is_excluded && !entityById.get(a.entity_id)!.is_excluded);

const vance = entityNamed("Vance Music LLC");
const checking = accountNamed(vance, "Operating Checking");

const doc = (over: Partial<DocumentRow>): DocumentRow => ({
  id: "doc-new",
  client_id: vance.client_id,
  entity_id: vance.id,
  account_id: checking.id,
  period: "2026-12",
  doc_type: "bank_statement",
  file_name: "december.pdf",
  mime_type: "application/pdf",
  size_bytes: 2048,
  sha256: "x",
  storage_path: "p",
  parse_status: "pending",
  parse_summary: null,
  parse_error: null,
  uploaded_by: "Test CPA",
  uploaded_at: "2026-12-21T15:00:00.000Z",
  ...over,
});

const views = (over: Partial<DocViewInput> = {}) =>
  buildDocViews({
    documents: ds.documents,
    allDocuments: ds.documents,
    entityById,
    accountById,
    accountPeriods: ds.account_periods,
    jobs: [],
    llmReady: false,
    timezone: "America/New_York",
    ...over,
  });

describe("document rows", () => {
  it("summarizes a parsed statement with its lines, balances and foot check", () => {
    const row = views().find((v) => v.docType === "bank_statement" && v.accountMask === "4471" && v.period === P)!;
    expect(row.entityName).toBe("MV Music");
    expect(row.periodText).toBe("Nov 2026");
    expect(row.summary).toMatchObject({ count: "34 lines", opening_cents: 18432055, ending_cents: 16282858, endingLabel: "Ending", asOf: "Statement ending Nov 30, 2026" });
    expect(row.summary.foot).toEqual({ tone: "ok", label: "Foots", variance_cents: 0 });
    expect(row.superseded).toBe(false);
    expect(row.can).toEqual({ balances: false, extract: false, review: false });
    expect(row.uploadedText).toMatch(/Dec 10, 2026/);
  });

  it("lists every flagged item with its line number", () => {
    const row = views().find((v) => v.notes.length > 0)!;
    expect(row.notes[0].where).toMatch(/^Line \d+$/);
    const fileLevel = views({ documents: [doc({ parse_status: "needs_review", parse_summary: { ambiguities: [{ line_no: null, note: "Check the header." }] } })] })[0];
    expect(fileLevel.notes).toEqual([{ where: "File", note: "Check the header." }]);
  });

  it("shows a foot variance to the cent and never offers to sign it away", () => {
    const off = doc({
      parse_status: "needs_review",
      parse_summary: { line_count: 3, opening_balance_cents: 100000, ending_balance_cents: 90000, balances_foot: false, foot_variance_cents: -1234, parser: "csv", ambiguities: [] },
    });
    const row = views({ documents: [off], allDocuments: [...ds.documents, off] })[0];
    expect(row.summary.foot).toEqual({ tone: "bad", label: "Does not foot", variance_cents: -1234 });
    expect(row.can.review).toBe(false);
    expect(row.can.balances).toBe(true);
    expect(row.balances).toMatchObject({ isCard: false, defaultEndDate: "2026-12-31", label: "MV Music Operating Checking ...4471, Dec 2026" });
  });

  it("offers manual balances for an unread PDF statement, and Claude only when it is configured", () => {
    const pending = doc({});
    const without = views({ documents: [pending], allDocuments: [...ds.documents, pending] })[0];
    expect(without.can).toEqual({ balances: true, extract: false, review: false });
    const withKey = views({ documents: [pending], allDocuments: [...ds.documents, pending], llmReady: true })[0];
    expect(withKey.can.extract).toBe(true);
  });

  it("offers nothing for a verified month or an excluded entity", () => {
    const card = accountNamed(vance, "Business Card");
    const verified = doc({ account_id: card.id, period: P, doc_type: "card_statement" });
    expect(views({ documents: [verified], llmReady: true })[0].can).toEqual({ balances: false, extract: false, review: false });

    const excluded = ds.entities.find((e) => e.is_excluded)!;
    const stored = doc({ entity_id: excluded.id, account_id: null, doc_type: "invoice", period: null, parse_status: "not_applicable" });
    const row = views({ documents: [stored], llmReady: true })[0];
    expect(row.entityExcluded).toBe(true);
    expect(row.periodText).toBe("Any month");
    expect(row.can.extract).toBe(false);
  });

  it("marks the earlier file as replaced when a later upload takes its place", () => {
    const seeded = ds.documents.find((d) => d.doc_type === "bank_statement" && d.account_id === checking.id && d.period === P)!;
    const newer = doc({ id: "doc-csv", period: P, file_name: "november.csv", parse_status: "parsed", parse_summary: { line_count: 34, balances_foot: true, parser: "csv" } });
    const aps = ds.account_periods.map((ap): AccountPeriod => (ap.account_id === checking.id && ap.period === P ? { ...ap, statement_document_id: newer.id } : ap));
    const rows = views({ documents: [seeded, newer], allDocuments: [...ds.documents, newer], accountPeriods: aps });
    expect(rows.find((r) => r.id === seeded.id)!.superseded).toBe(true);
    expect(rows.find((r) => r.id === newer.id)!.superseded).toBe(false);

    const register = ds.documents.find((d) => d.doc_type === "qbo_transaction_detail" && d.account_id === checking.id && d.period === P)!;
    const later = { ...register, id: "reg-2", uploaded_at: "2026-12-21T16:00:00.000Z" };
    const regRows = views({ documents: [register, later], allDocuments: [...ds.documents, later] });
    expect(regRows.find((r) => r.id === register.id)!.superseded).toBe(true);
    expect(regRows.find((r) => r.id === "reg-2")!.summary.extra).toBe("Register complete through Nov 21, 2026");
  });

  it("counts only files that still ask something of the CPA", () => {
    const seeded = ds.documents.find((d) => d.doc_type === "bank_statement" && d.account_id === checking.id && d.period === P)!;
    // A PDF keyed by hand, then replaced by the bank's CSV: nothing left to review on it.
    const keyed = doc({ id: "doc-keyed", parse_status: "needs_review", parse_summary: { line_count: 0, parser: "manual", ambiguities: [{ line_no: null, note: "Balances entered by hand." }] } });
    const csv = doc({ id: "doc-csv", file_name: "december.csv", mime_type: "text/csv", parse_status: "parsed", parse_summary: { line_count: 9, balances_foot: true, parser: "csv" } });
    // An unread PDF uploaded over the November statement that was read.
    const extra = doc({ id: "doc-extra", period: P, file_name: "november-again.pdf" });
    // A fresh unread PDF for another account: this one does wait on the CPA.
    const waiting = doc({ id: "doc-waiting", account_id: accountNamed(vance, "Reserve Savings").id, file_name: "savings.pdf" });
    const december: AccountPeriod = { ...ds.account_periods.find((ap) => ap.account_id === checking.id && ap.period === P)!, id: "ap-dec", period: "2026-12", statement_document_id: csv.id, recon_status: "not_ready" };
    const all = [...ds.documents, keyed, csv, extra, waiting];
    const rows = views({ documents: [seeded, keyed, csv, extra, waiting], allDocuments: all, accountPeriods: [...ds.account_periods, december], llmReady: true });
    const by = (id: string) => rows.find((r) => r.id === id)!;

    expect(by("doc-keyed")).toMatchObject({ superseded: true, aside: false, can: { balances: false, extract: false, review: false } });
    expect(by("doc-extra")).toMatchObject({ superseded: false, aside: true, can: { balances: false, extract: false, review: false } });
    expect(by("doc-waiting")).toMatchObject({ superseded: false, aside: false, can: { balances: true, extract: true, review: false } });
    expect(by(seeded.id).aside).toBe(false);
    expect(attention(rows)).toEqual({ needReview: 0, unread: 1 });
  });

  it("attaches the open or failed extraction job and holds back other actions while it runs", () => {
    const parsing = doc({ parse_status: "parsing" });
    const job: Job = {
      id: "job-1",
      kind: "parse_document",
      status: "running",
      entity_id: vance.id,
      account_id: checking.id,
      period: "2026-12",
      document_id: parsing.id,
      total: 5,
      done: 2,
      attempts: 0,
      error: null,
      cursor: { processed_ids: ["1-3"], note: "{}" },
      created_at: "2026-12-21T15:00:00.000Z",
      updated_at: "2026-12-21T15:01:00.000Z",
    };
    const row = views({ documents: [parsing], allDocuments: [...ds.documents, parsing], jobs: [job], llmReady: true })[0];
    expect(row.job).toEqual({ id: "job-1", status: "running", done: 2, total: 5, attempts: 0, error: null });
    expect(row.can).toEqual({ balances: false, extract: false, review: false });
    // The cursor carries staged statement lines and is never part of the view.
    expect(JSON.stringify(row)).not.toContain("processed_ids");
  });

  it("writes no em dashes", () => {
    expect(hasEmDash(JSON.stringify(views()))).toBe(false);
  });
});

describe("what is still missing", () => {
  const checklist = buildChecklist({ accounts: included, entityById, accountPeriods: ds.account_periods, documents: ds.documents.filter((d) => d.period === P), period: P, today: TODAY });
  const row = (entity: string, account: string) => checklist.rows.find((r) => r.entityName === entity && r.accountName === account)!;

  it("lists included accounts only", () => {
    expect(checklist.rows).toHaveLength(included.length);
    expect(checklist.rows.some((r) => r.accountName === "Blocked Trust Account")).toBe(false);
  });

  it("shows what is on file with the file's name", () => {
    const r = row("MV Music", "Operating Checking");
    expect(r.statement).toMatchObject({ state: "on_file", tone: "ok", label: "Statement on file" });
    expect(r.statement.detail).toMatch(/4471/);
    expect(r.register).toMatchObject({ state: "on_file", label: "QBO export on file" });
  });

  it("flags a statement or export that is due and not in the vault", () => {
    expect(row("MV Touring", "Multi-Currency Wallet").statement).toMatchObject({ state: "missing", tone: "bad", label: "Statement missing" });
    expect(row("MV Touring", "Tour Card").register).toMatchObject({ state: "missing", tone: "bad", label: "QBO export missing" });
    expect(checklist.missing).toBe(3);
  });

  it("does not call a file missing before the statement has closed", () => {
    const next = buildChecklist({ accounts: [checking], entityById, accountPeriods: ds.account_periods, documents: [], period: "2026-12", today: TODAY });
    expect(next.rows[0].statement).toMatchObject({ state: "not_due", tone: "idle" });
    expect(next.rows[0].statement.detail).toBe("The statement closes Dec 31, 2026.");
    expect(next.rows[0].register.state).toBe("not_due");
    expect(next.missing).toBe(0);
  });

  it("says when a PDF is stored but not read, and when balances are on file without a statement file", () => {
    const pdf = doc({ period: "2026-12" });
    const waiting = buildChecklist({ accounts: [checking], entityById, accountPeriods: ds.account_periods, documents: [pdf], period: "2026-12", today: "2027-01-05" });
    expect(waiting.rows[0].statement).toMatchObject({ state: "waiting", tone: "warn", label: "Statement stored, not read", detail: "december.pdf" });
    expect(waiting.attention).toBe(1);

    const october = buildChecklist({ accounts: [checking], entityById, accountPeriods: ds.account_periods, documents: [], period: "2026-10", today: TODAY });
    expect(october.rows[0].statement).toMatchObject({ state: "on_file", label: "Balances on file" });
    expect(october.rows[0].register).toMatchObject({ state: "on_file", label: "QBO balance on file" });
  });
});

describe("filters and formatting", () => {
  it("matches a group or a single type", () => {
    expect(matchesType("card_statement", "statements")).toBe(true);
    expect(matchesType("qbo_pnl", "qbo")).toBe(true);
    expect(matchesType("invoice", "supporting")).toBe(true);
    expect(matchesType("invoice", "qbo")).toBe(false);
    expect(matchesType("qbo_pnl", "qbo_pnl")).toBe(true);
    expect(matchesType("qbo_pnl", "all")).toBe(true);
  });

  it("accepts only real months and prints sizes", () => {
    expect(isPeriod("2026-11")).toBe(true);
    expect(isPeriod("2026-13")).toBe(false);
    expect(isPeriod(undefined)).toBe(false);
    expect(formatSize(70)).toBe("70 B");
    expect(formatSize(2269)).toBe("2.2 KB");
    expect(formatSize(256027)).toBe("250 KB");
    expect(formatSize(3 * 1024 * 1024)).toBe("3.0 MB");
  });
});
