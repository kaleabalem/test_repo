import { readFileSync } from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionUser } from "@/lib/auth";
import { MemoryStore } from "@/lib/db/memory-store";
import type { Account, AccountPeriod, Entity } from "@/lib/db/types";
import { fingerprintRegister } from "@/lib/engine/tieout";
import { hasEmDash } from "@/lib/format";
import { buildDemoDataset } from "@/lib/seed/demo";

const llm = vi.hoisted(() => ({
  available: false,
  meta: vi.fn(),
  pages: vi.fn(),
  facts: vi.fn(),
}));

vi.mock("@/lib/llm/client", async (original) => ({
  ...(await original<typeof import("@/lib/llm/client")>()),
  llmAvailable: () => llm.available,
}));
vi.mock("@/lib/llm/extract", () => ({
  extractStatementMeta: llm.meta,
  extractStatementPages: llm.pages,
  extractDocumentFacts: llm.facts,
}));

import { LlmError } from "@/lib/llm/client";

import { IngestError } from "../errors";
import {
  ingestUpload,
  markDocumentReviewed,
  planPageWindows,
  retryParseJob,
  saveManualBalances,
  startExtraction,
  statementWindow,
  stepParseJob,
  type UploadInput,
} from "../pipeline";
import { statementCsv } from "../samples";

const user: SessionUser = { id: "u1", email: "cpa@example.com", name: "Test CPA", role: "principal" };
const P = "2026-11";
const NEXT = "2026-12";
const enc = (text: string) => new TextEncoder().encode(text);
const PDF = enc("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n");
const sample = (name: string) => new Uint8Array(readFileSync(path.join(process.cwd(), "samples", name)));

let store: MemoryStore;
let vance: Entity;
let checking: Account;
let card: Account;
let reyes: Entity;

const base = (over: Partial<UploadInput> = {}): UploadInput => ({
  clientId: vance.client_id,
  entityId: vance.id,
  accountId: checking.id,
  period: NEXT,
  docType: "bank_statement",
  fileName: "december.csv",
  mimeType: "text/csv",
  bytes: enc(DECEMBER),
  ...over,
});

const DECEMBER = [
  "Date,Description,Amount,Balance",
  "12/01/2026,ACH DEBIT PINE & ALDER PROPERTY RENT,-3200.00,159628.58",
  "12/03/2026,SOUNDEXCHANGE ROYALTY PMT 4471,9100.25,168728.83",
  "12/04/2026,CHECK 1051,-410.00,168318.83",
].join("\n");

const refusal = async (p: Promise<unknown>): Promise<IngestError> => {
  try {
    await p;
  } catch (err) {
    if (err instanceof IngestError) return err;
    throw err;
  }
  throw new Error("Expected the upload to be refused.");
};

const apFor = async (account: Account, period: string): Promise<AccountPeriod> =>
  (await store.find("account_periods", { account_id: account.id, period }))!;

beforeEach(async () => {
  llm.available = false;
  llm.meta.mockReset();
  llm.pages.mockReset();
  llm.facts.mockReset();
  store = new MemoryStore(buildDemoDataset("2026-12-21"));
  const entities = await store.list("entities");
  vance = entities.find((e) => e.name === "Vance Music LLC")!;
  reyes = entities.find((e) => e.name === "Reyes Sound LLC")!;
  const accounts = await store.list("accounts", { where: { entity_id: vance.id } });
  checking = accounts.find((a) => a.name === "Operating Checking")!;
  card = accounts.find((a) => a.account_type === "credit_card")!;
});

describe("ingestUpload: checks before anything is stored", () => {
  it("refuses an entity that is not the client's, and an account that is not the entity's", async () => {
    const wrongEntity = await refusal(ingestUpload(store, user, base({ entityId: reyes.id })));
    expect(wrongEntity).toMatchObject({ code: "invalid", status: 400 });
    expect(wrongEntity.message).toMatch(/does not belong to the selected client/);

    const reyesAccount = (await store.list("accounts", { where: { entity_id: reyes.id } }))[0];
    const wrongAccount = await refusal(ingestUpload(store, user, base({ accountId: reyesAccount.id })));
    expect(wrongAccount.message).toMatch(/does not belong to Vance Music LLC/);
  });

  it("requires an account and a month for statements, and CSV for QBO exports", async () => {
    expect((await refusal(ingestUpload(store, user, base({ accountId: null })))).message).toMatch(/Pick the account/);
    expect((await refusal(ingestUpload(store, user, base({ period: null })))).message).toMatch(/Pick the month/);
    const xlsx = await refusal(ingestUpload(store, user, base({ docType: "qbo_pnl", fileName: "pnl.xlsx", mimeType: "" })));
    expect(xlsx).toMatchObject({ code: "unreadable", status: 422 });
    expect(xlsx.message).toMatch(/Export to CSV/);
    const big = await refusal(ingestUpload(store, user, base({ bytes: new Uint8Array(10 * 1024 * 1024 + 1) })));
    expect(big).toMatchObject({ code: "too_large", status: 413 });
  });

  it("takes a larger file when the route says it came straight from storage, up to that limit", async () => {
    const twelve = new Uint8Array(12 * 1024 * 1024).fill(65);
    twelve.set(enc("%PDF-1.4\n"));
    const doc = { docType: "other" as const, accountId: null, period: null, fileName: "tour-binder.pdf", mimeType: "application/pdf" };
    const kept = await ingestUpload(store, user, base({ ...doc, bytes: twelve, maxBytes: 20 * 1024 * 1024 }));
    expect(kept.outcome).toBe("stored");
    expect(kept.document.size_bytes).toBe(twelve.byteLength);

    const over = await refusal(ingestUpload(store, user, base({ ...doc, fileName: "tour-binder-2.pdf", bytes: new Uint8Array(20 * 1024 * 1024 + 1).fill(66), maxBytes: 20 * 1024 * 1024 })));
    expect(over).toMatchObject({ code: "too_large", status: 413 });
    expect(over.message).toMatch(/larger than 20 MB/);
  });

  it("refuses a statement whose title rows name a different account", async () => {
    const before = (await store.list("documents")).length;
    const named = (mask: string) => enc(`First Harbor Bank\nAccount,Operating Checking ...${mask}\n\n${DECEMBER}`);
    const wrong = await refusal(ingestUpload(store, user, base({ bytes: named("2290") })));
    expect(wrong).toMatchObject({ code: "invalid", status: 400 });
    expect(wrong.message).toMatch(/names an account ending 2290, but it was uploaded to MV Music Operating Checking \.\.\.4471/);
    expect(wrong.message).toMatch(/Nothing was stored/);
    expect(await store.list("documents")).toHaveLength(before);
    expect(await store.list("statement_lines", { where: { account_id: checking.id, period: NEXT } })).toHaveLength(0);

    // The same file for the account it names is read. Other accounts named in transaction rows do not count.
    const right = await ingestUpload(store, user, base({ bytes: named("4471") }));
    expect(right.outcome).toBe("parsed");
  });

  it("stores nothing when the file cannot be read or is for another month", async () => {
    const before = (await store.list("documents")).length;
    const unreadable = await refusal(ingestUpload(store, user, base({ bytes: enc("a,b\n1,2\n") })));
    expect(unreadable.code).toBe("unreadable");
    expect(unreadable.message).toMatch(/Nothing was stored/);
    const wrongMonth = await refusal(ingestUpload(store, user, base({ period: "2026-09" })));
    expect(wrongMonth.message).toMatch(/None of the 3 lines .* fall in the statement window/);
    expect((await store.list("documents")).length).toBe(before);
    expect(await store.list("statement_lines", { where: { account_id: checking.id, period: NEXT } })).toEqual([]);
  });
});

describe("ingestUpload: statement CSV", () => {
  it("stores the file, inserts the lines, updates the account period and audits both steps", async () => {
    const res = await ingestUpload(store, user, base());
    expect(res.outcome).toBe("parsed");
    expect(res.document).toMatchObject({
      entity_id: vance.id,
      client_id: vance.client_id,
      account_id: checking.id,
      period: NEXT,
      doc_type: "bank_statement",
      parse_status: "parsed",
      uploaded_by: "Test CPA",
      size_bytes: enc(DECEMBER).byteLength,
    });
    expect(res.document.parse_summary).toMatchObject({
      line_count: 3,
      opening_balance_cents: 16282858,
      ending_balance_cents: 16831883,
      balances_foot: true,
      foot_variance_cents: 0,
      statement_end_date: "2026-12-31",
      parser: "csv",
      ambiguities: [],
    });
    expect(res.document.storage_path).toBe(`${vance.client_id}/${vance.id}/${NEXT}/${res.document.sha256.slice(0, 12)}-december.csv`);
    expect(await store.getFile(res.document.storage_path)).toEqual(enc(DECEMBER));

    const lines = await store.list("statement_lines", { where: { account_id: checking.id, period: NEXT }, orderBy: "line_no" });
    expect(lines.map((l) => [l.line_no, l.posted_date, l.amount_cents, l.running_balance_cents])).toEqual([
      [1, "2026-12-01", -320000, 15962858],
      [2, "2026-12-03", 910025, 16872883],
      [3, "2026-12-04", -41000, 16831883],
    ]);
    // Entities are never mixed: every row carries the document's entity.
    expect(lines.every((l) => l.entity_id === vance.id && l.document_id === res.document.id)).toBe(true);

    const ap = await apFor(checking, NEXT);
    expect(ap).toMatchObject({
      entity_id: vance.id,
      statement_document_id: res.document.id,
      statement_start_date: "2026-12-01",
      statement_end_date: "2026-12-31",
      opening_balance_cents: 16282858,
      ending_balance_cents: 16831883,
      tieout_run_at: null,
    });

    const logs = await store.list("audit_logs", { where: { subject_id: res.document.id } });
    expect(logs.map((l) => l.action).sort()).toEqual(["document.parse", "document.upload"]);
    expect(logs.every((l) => l.actor === "Test CPA" && l.entity_id === vance.id && !hasEmDash(l.summary))).toBe(true);
    // The audit trail never carries file contents.
    expect(JSON.stringify(logs)).not.toMatch(/SOUNDEXCHANGE/);
    expect(hasEmDash(res.message)).toBe(false);
  });

  it("rejects the same file a second time and names the earlier upload", async () => {
    const first = await ingestUpload(store, user, base());
    const count = (await store.list("documents")).length;
    const dup = await refusal(ingestUpload(store, user, base({ fileName: "renamed.csv" })));
    expect(dup).toMatchObject({ code: "duplicate", status: 409 });
    expect(dup.message).toContain('"december.csv"');
    expect(dup.message).toMatch(/uploaded .* by Test CPA/);
    expect(dup.detail).toMatchObject({ document_id: first.document.id });
    expect((await store.list("documents")).length).toBe(count);
    // The same bytes for another entity are a different document.
    const reyesAccount = (await store.list("accounts", { where: { entity_id: reyes.id } }))[0];
    const other = await ingestUpload(store, user, base({ clientId: reyes.client_id, entityId: reyes.id, accountId: reyesAccount.id }));
    expect(other.document).toMatchObject({ entity_id: reyes.id, sha256: first.document.sha256 });
    expect(other.document.id).not.toBe(first.document.id);
    const reyesLines = await store.list("statement_lines", { where: { account_id: reyesAccount.id, period: NEXT } });
    expect(reyesLines).toHaveLength(3);
    expect(reyesLines.every((l) => l.entity_id === reyes.id)).toBe(true);
  });

  it("asks before replacing a statement, then keeps unchanged lines in place", async () => {
    await ingestUpload(store, user, base());
    const before = await store.list("statement_lines", { where: { account_id: checking.id, period: NEXT }, orderBy: "line_no" });
    const revised = `${DECEMBER}\n12/05/2026,WIRE IN LABEL ADVANCE,25000.00,193318.83`;

    const exists = await refusal(ingestUpload(store, user, base({ bytes: enc(revised), fileName: "december-full.csv" })));
    expect(exists).toMatchObject({ code: "statement_exists", status: 409 });
    expect(exists.message).toMatch(/A statement already exists for .*Operating Checking \.\.\.4471, Dec 2026: "december\.csv"/);
    expect(await store.find("documents", { file_name: "december-full.csv" })).toBeNull();

    const res = await ingestUpload(store, user, base({ bytes: enc(revised), fileName: "december-full.csv", replace: true }));
    expect(res.outcome).toBe("parsed");
    expect(res.message).toMatch(/3 lines unchanged, 1 added, 0 removed/);
    const after = await store.list("statement_lines", { where: { account_id: checking.id, period: NEXT }, orderBy: "line_no" });
    expect(after).toHaveLength(4);
    expect(after.slice(0, 3).map((l) => l.id)).toEqual(before.map((l) => l.id));
    expect(after.every((l) => l.document_id === res.document.id)).toBe(true);
    expect((await apFor(checking, NEXT)).ending_balance_cents).toBe(19331883);
    // The earlier file stays in the vault.
    expect(await store.find("documents", { file_name: "december.csv" })).not.toBeNull();
  });

  it("re-uploading the month's statement keeps every line, hold and decision attached", async () => {
    const linesBefore = await store.list("statement_lines", { where: { account_id: checking.id, period: P }, orderBy: "line_no" });
    const holdsBefore = await store.list("hold_items", { where: { account_id: checking.id, period: P } });
    const res = await ingestUpload(
      store,
      user,
      base({ period: P, replace: true, fileName: "nov.csv", bytes: sample("Vance-Music-LLC_Operating-Checking-4471_2026-11_bank-statement.csv") }),
    );
    expect(res.message).toMatch(/34 lines unchanged, 0 added, 0 removed/);
    const linesAfter = await store.list("statement_lines", { where: { account_id: checking.id, period: P }, orderBy: "line_no" });
    expect(linesAfter.map((l) => l.id)).toEqual(linesBefore.map((l) => l.id));
    expect(await store.list("hold_items", { where: { account_id: checking.id, period: P } })).toEqual(holdsBefore);
    const ap = await apFor(checking, P);
    expect(ap).toMatchObject({ opening_balance_cents: 18432055, ending_balance_cents: 16282858, statement_document_id: res.document.id, tieout_run_at: null, unexplained_cents: null });
    // The tie-out on file was against the earlier upload, so its derived matches are cleared for the next run.
    expect(await store.list("reconciliation_matches", { where: { account_period_id: ap.id } })).toEqual([]);
  });

  it("refuses a replacement that would drop lines carrying decisions", async () => {
    const holds = await store.list("hold_items");
    const decided = holds.find((h) => h.statement_line_id && h.status !== "open" && h.status !== "dismissed" && h.period === P)!;
    expect(decided).toBeTruthy();
    const account = (await store.get("accounts", decided.account_id))!;
    const entity = (await store.get("entities", account.entity_id))!;
    const ap = await apFor(account, P);
    const lines = await store.list("statement_lines", { where: { account_id: account.id, period: P } });
    const without = statementCsv(account, ap, lines.filter((l) => l.id !== decided.statement_line_id));

    const err = await refusal(
      ingestUpload(store, user, { ...base(), clientId: entity.client_id, entityId: entity.id, accountId: account.id, period: P, replace: true, bytes: enc(without), fileName: "short.csv" }),
    );
    expect(err).toMatchObject({ code: "locked", status: 409 });
    expect(err.message).toMatch(/already carry a decision/);
    expect((await store.list("statement_lines", { where: { account_id: account.id, period: P } })).length).toBe(lines.length);
    expect(await store.get("hold_items", decided.id)).toEqual(decided);
    expect(await store.find("documents", { file_name: "short.csv" })).toBeNull();
  });

  it("never touches a verified month", async () => {
    const october = DECEMBER.replace(/12\/0/g, "10/0");
    const err = await refusal(ingestUpload(store, user, base({ period: "2026-10", bytes: enc(october), replace: true })));
    expect(err).toMatchObject({ code: "locked" });
    expect(err.message).toMatch(/reconciled and verified/);
  });

  it("flags a statement that does not foot and records the variance without adjusting anything", async () => {
    const text = ["Beginning Balance,162828.58", "Ending Balance,168318.80", "", DECEMBER.split("\n")[0].replace(",Balance", ""), ...DECEMBER.split("\n").slice(1).map((l) => l.split(",").slice(0, 3).join(","))].join("\n");
    const res = await ingestUpload(store, user, base({ bytes: enc(text) }));
    expect(res.outcome).toBe("needs_review");
    expect(res.document.parse_status).toBe("needs_review");
    expect(res.document.parse_summary).toMatchObject({ balances_foot: false, foot_variance_cents: -3, opening_balance_cents: 16282858, ending_balance_cents: 16831880 });
    expect(res.notes[0]).toMatch(/does not foot.*variance of \(\$0\.03\)\. Nothing was adjusted\./);
    const lines = await store.list("statement_lines", { where: { account_id: checking.id, period: NEXT } });
    expect(lines.reduce((s, l) => s + l.amount_cents, 0)).toBe(549025);
    expect((await apFor(checking, NEXT)).ending_balance_cents).toBe(16831880);
    await expect(markDocumentReviewed(store, user, res.document.id)).rejects.toThrow(/never signed away/);
  });

  it("stores files for an excluded entity without reading them into a close", async () => {
    const foundation = (await store.list("entities")).find((e) => e.is_excluded)!;
    const account = (await store.list("accounts", { where: { entity_id: foundation.id } }))[0];
    const closesBefore = await store.list("close_periods", { where: { entity_id: foundation.id } });
    const res = await ingestUpload(store, user, base({ clientId: foundation.client_id, entityId: foundation.id, accountId: account.id }));
    expect(res.outcome).toBe("stored");
    expect(res.document.parse_status).toBe("not_applicable");
    expect(res.message).toMatch(/excluded from the close/);
    expect(await store.list("statement_lines", { where: { account_id: account.id } })).toEqual([]);
    expect(await store.find("account_periods", { account_id: account.id, period: NEXT })).toBeNull();
    // The upload does not open a close month for the excluded entity either.
    expect(await store.list("close_periods", { where: { entity_id: foundation.id } })).toEqual(closesBefore);
  });
});

describe("ingestUpload: QBO exports", () => {
  const detail = () => sample("Vance-Music-LLC_Operating-Checking-4471_2026-11_qbo-transaction-detail.csv");
  const register = (over: Partial<UploadInput> = {}) =>
    base({ period: P, docType: "qbo_transaction_detail", fileName: "detail.csv", bytes: detail(), ...over });

  it("replaces the register in place: same rows keep their id and reference, the balance and cutoff are set", async () => {
    const before = await store.list("qbo_transactions", { where: { account_id: checking.id, period: P } });
    const apBefore = await apFor(checking, P);
    const res = await ingestUpload(store, user, register());
    expect(res.outcome).toBe("parsed");
    expect(res.message).toMatch(/18 already on file, 0 new, 0 no longer in QBO/);

    const after = await store.list("qbo_transactions", { where: { account_id: checking.id, period: P } });
    const byId = new Map(after.map((t) => [t.id, t]));
    expect(after).toHaveLength(before.length);
    for (const t of before) {
      const now = byId.get(t.id)!;
      expect(now.row_ref).toBe(t.row_ref);
      expect([now.txn_date, now.category, now.cleared_status, now.is_voided]).toEqual([t.txn_date, t.category, t.cleared_status, t.is_voided]);
      expect(now.entity_id).toBe(vance.id);
      expect(now.document_id).toBe(res.document.id);
    }
    // QBO exports a voided check as 0.00. The amount it had before the void stays on file, flagged as voided.
    const voided = before.find((t) => t.is_voided)!;
    expect(byId.get(voided.id)).toMatchObject({ amount_cents: voided.amount_cents, is_voided: true, memo: "Voided" });

    const ap = await apFor(checking, P);
    expect(ap.qbo_balance_cents).toBe(apBefore.qbo_balance_cents);
    expect(ap.feed_cutoff_date).toBe("2026-11-28");
    expect(ap.tieout_run_at).toBeNull();
    expect(res.document.parse_summary).toMatchObject({ line_count: 18, ending_balance_cents: apBefore.qbo_balance_cents, statement_end_date: "2026-11-30", parser: "csv" });
  });

  it("uses the feed cutoff date the uploader supplies", async () => {
    await ingestUpload(store, user, register({ feedCutoffDate: "2026-11-21" }));
    expect((await apFor(checking, P)).feed_cutoff_date).toBe("2026-11-21");
  });

  it("adds, changes and removes rows when the export differs, and clears their derived matches", async () => {
    const text = new TextDecoder().decode(detail());
    const rows = text.split("\n");
    const rent = rows.findIndex((r) => r.includes("ACH DEBIT PINE & ALDER PROPERTY RENT"));
    const removed = (await store.list("qbo_transactions", { where: { account_id: checking.id, period: P } })).find((t) => t.memo?.includes("PINE & ALDER"))!;
    rows.splice(rent, 1, ',11/03/2026,Expense,,,NEW ROW,Bank Fees,C,-25.00,"0.00"');
    const res = await ingestUpload(store, user, register({ bytes: enc(rows.join("\n")) }));
    expect(res.message).toMatch(/17 already on file, 1 new, 1 no longer in QBO/);
    // The edited export no longer adds up, and says so.
    expect(res.outcome).toBe("needs_review");
    expect(await store.get("qbo_transactions", removed.id)).toBeNull();
    expect(await store.list("reconciliation_matches", { where: { qbo_transaction_id: removed.id } })).toEqual([]);
    const added = await store.find("qbo_transactions", { account_id: checking.id, row_ref: "TD-4471-261103-01" });
    expect(added).toMatchObject({ amount_cents: -2500, category: "Bank Fees", entity_id: vance.id, period: P });
  });

  it("refuses an export for another account or another month", async () => {
    const wrongAccount = await refusal(ingestUpload(store, user, register({ accountId: card.id })));
    expect(wrongAccount.code).toBe("unreadable");
    expect(wrongAccount.message).toMatch(/This export is for Operating Checking \(4471\)/);
    const wrongMonth = await refusal(ingestUpload(store, user, register({ period: NEXT })));
    expect(wrongMonth.message).toMatch(/None of the 18 rows/);
    expect(await store.find("documents", { file_name: "detail.csv" })).toBeNull();
  });

  it("refreshes the rows of a verified month without touching its reconciliation", async () => {
    const october = new TextDecoder().decode(detail()).replace(/,11\/(\d\d)\/2026/g, ",10/$1/2026");
    const before = await apFor(checking, "2026-10");
    expect(before.recon_status).toBe("verified");
    const res = await ingestUpload(store, user, register({ period: "2026-10", bytes: enc(october) }));
    expect(res.message).toMatch(/This month is verified/);
    expect(await apFor(checking, "2026-10")).toEqual(before);
    expect((await store.list("qbo_transactions", { where: { account_id: checking.id, period: "2026-10" } })).length).toBe(18);
  });

  it("raises a closed-period drift alert when the register of a verified month changes", async () => {
    const october = new TextDecoder().decode(detail()).replace(/,11\/(\d\d)\/2026/g, ",10/$1/2026");
    const ap = await apFor(checking, "2026-10");
    const driftAlerts = () => store.list("hygiene_alerts", { where: { account_id: checking.id, period: "2026-10", kind: "closed_period_drift" } });

    // Sign the month off against the register as first exported.
    await ingestUpload(store, user, register({ period: "2026-10", bytes: enc(october) }));
    const onFile = await store.list("qbo_transactions", { where: { account_id: checking.id, period: "2026-10" } });
    await store.remove("hygiene_alerts", { account_id: checking.id, kind: "closed_period_drift" });
    await store.update("account_periods", ap.id, { qbo_fingerprint: fingerprintRegister(onFile) });
    const signedOff = await apFor(checking, "2026-10");

    // A later export in which one closed row was recategorized.
    const edited = october.replace("Legal & Professional,C,", "Office Supplies,C,");
    expect(edited).not.toBe(october);
    const res = await ingestUpload(store, user, register({ period: "2026-10", bytes: enc(edited), fileName: "detail-later.csv" }));
    expect(res.message).toMatch(/Closed-period drift: the register for Oct 2026 no longer matches/);
    const alerts = await driftAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ entity_id: vance.id, severity: "critical", status: "open" });
    // The check only raises the alert. The sign-off itself is untouched.
    expect(await apFor(checking, "2026-10")).toEqual(signedOff);
  });

  it("replaces report lines for the entity, month and report, and keeps intercompany tags", async () => {
    const pnlBefore = await store.list("report_lines", { where: { entity_id: vance.id, period: P, report: "pnl" }, orderBy: "sort_order" });
    const other = await store.list("report_lines", { where: { entity_id: reyes.id } });
    const pnl = await ingestUpload(store, user, base({ accountId: null, period: P, docType: "qbo_pnl", fileName: "pnl.csv", bytes: sample("Vance-Music-LLC_2026-11_qbo-profit-and-loss.csv") }));
    expect(pnl.outcome).toBe("parsed");
    const pnlAfter = await store.list("report_lines", { where: { entity_id: vance.id, period: P, report: "pnl" }, orderBy: "sort_order" });
    expect(pnlAfter.map((l) => [l.section, l.account_name, l.amount_cents, l.ytd_cents])).toEqual(pnlBefore.map((l) => [l.section, l.account_name, l.amount_cents, l.ytd_cents]));
    expect(pnlAfter.every((l) => l.document_id === pnl.document.id)).toBe(true);

    const bs = await ingestUpload(store, user, base({ accountId: null, period: P, docType: "qbo_balance_sheet", fileName: "bs.csv", bytes: sample("Vance-Music-LLC_2026-11_qbo-balance-sheet.csv") }));
    const lines = await store.list("report_lines", { where: { entity_id: vance.id, period: P, report: "balance_sheet" } });
    expect(lines).toHaveLength(9);
    expect(lines.filter((l) => l.is_intercompany).map((l) => l.account_name).sort()).toEqual(["Due from MV Touring", "Due from Slow Tide"]);
    expect(bs.document.parse_status).toBe("parsed");
    // Other months and other entities are untouched.
    expect((await store.list("report_lines", { where: { entity_id: vance.id, period: "2026-10" } })).length).toBeGreaterThan(0);
    expect(await store.list("report_lines", { where: { entity_id: reyes.id } })).toEqual(other);

    const wrong = await refusal(ingestUpload(store, user, base({ accountId: null, period: NEXT, docType: "qbo_pnl", fileName: "pnl2.csv", bytes: enc(`${new TextDecoder().decode(sample("Vance-Music-LLC_2026-11_qbo-profit-and-loss.csv"))}\n`) })));
    expect(wrong.message).toMatch(/is for November 2026 but it was uploaded for December 2026/);
  });

  it("upserts the account list and never deletes an account", async () => {
    const before = await store.list("coa_accounts", { where: { entity_id: vance.id } });
    const text = ["Vance Music LLC", "Account List", "", "Account,Type,Detail Type", "Royalty Income,Other Income,", "Sample Clearance,Expenses,Other Business Expenses"].join("\n");
    const res = await ingestUpload(store, user, base({ accountId: null, period: null, docType: "qbo_account_list", fileName: "coa.csv", bytes: enc(text) }));
    expect(res.message).toMatch(/1 added, 1 updated, 0 unchanged/);
    expect(res.message).toMatch(/No account was deleted/);
    const after = await store.list("coa_accounts", { where: { entity_id: vance.id } });
    expect(after).toHaveLength(before.length + 1);
    expect(after.find((c) => c.name === "Royalty Income")).toMatchObject({ account_type: "Other Income", number: "1010", is_active: true });
    expect(after.find((c) => c.name === "Sample Clearance")).toMatchObject({ entity_id: vance.id, is_balance_sheet: false, detail_type: "Other Business Expenses" });
    expect(after.filter((c) => !c.is_active)).toEqual([]);
    expect(res.notes.join(" ")).toMatch(/35 accounts on file are not in this list and were left active/);

    const again = await ingestUpload(store, user, base({ accountId: null, period: null, docType: "qbo_account_list", fileName: "coa2.csv", bytes: enc(`${text}\n`), markMissingInactive: true }));
    expect(again.message).toMatch(/35 marked inactive/);
    const final = await store.list("coa_accounts", { where: { entity_id: vance.id } });
    expect(final).toHaveLength(before.length + 1);
    expect(final.filter((c) => c.is_active).map((c) => c.name).sort()).toEqual(["Royalty Income", "Sample Clearance"]);
  });
});

describe("PDF statements without the Claude API key", () => {
  it("keeps the file, leaves it pending and explains what to do", async () => {
    const res = await ingestUpload(store, user, base({ fileName: "december.pdf", mimeType: "application/pdf", bytes: PDF }));
    expect(res.outcome).toBe("pending");
    expect(res.job).toBeNull();
    expect(res.document.parse_status).toBe("pending");
    expect(res.message).toMatch(/ANTHROPIC_API_KEY/);
    expect(res.message).toMatch(/CSV download/);
    expect(res.message).toMatch(/balances by hand/);
    expect(await store.getFile(res.document.storage_path)).toEqual(PDF);
    expect(await store.find("account_periods", { account_id: checking.id, period: NEXT })).toBeNull();
    await expect(startExtraction(store, user, res.document.id)).rejects.toThrow(/Claude is not configured/);
    expect(llm.meta).not.toHaveBeenCalled();
    expect(res.balancesByHand).toBe(true);
  });

  it("leaves the statement on file alone when an unread PDF is uploaded over it", async () => {
    const before = await apFor(checking, P);
    const lines = await store.list("statement_lines", { where: { account_id: checking.id, period: P } });
    const res = await ingestUpload(store, user, base({ period: P, fileName: "november-again.pdf", mimeType: "application/pdf", bytes: PDF, replace: true }));
    expect(res.outcome).toBe("pending");
    expect(res.balancesByHand).toBe(false);
    expect(res.message).toMatch(/The statement already on file for MV Music Operating Checking \.\.\.4471, Nov 2026 was left as it is/);
    expect(res.message).not.toMatch(/by hand/);
    expect(await apFor(checking, P)).toEqual(before);
    expect(await store.list("statement_lines", { where: { account_id: checking.id, period: P } })).toEqual(lines);
    // Balances keyed for the unread file would overwrite the statement that was read: refused.
    await expect(saveManualBalances(store, user, { documentId: res.document.id, statementEndDate: "2026-11-30", openingCents: 1, endingCents: 1 })).rejects.toThrow(/Another statement is on file/);
  });

  it("refuses a file that is named PDF but is not one", async () => {
    const err = await refusal(ingestUpload(store, user, base({ fileName: "december.pdf", mimeType: "application/pdf", bytes: enc("hello") })));
    expect(err.message).toMatch(/is not one/);
  });

  it("saves balances entered by hand to the account period, with parser manual", async () => {
    const res = await ingestUpload(store, user, base({ fileName: "december.pdf", mimeType: "application/pdf", bytes: PDF }));
    const saved = await saveManualBalances(store, user, { documentId: res.document.id, statementEndDate: "2026-12-31", openingCents: 16282858, endingCents: 16831883 });
    expect(saved.document.parse_status).toBe("needs_review");
    expect(saved.document.parse_summary).toMatchObject({ parser: "manual", line_count: 0, opening_balance_cents: 16282858, ending_balance_cents: 16831883, statement_end_date: "2026-12-31" });
    expect(saved.document.parse_summary?.balances_foot).toBeUndefined();
    expect(saved.document.parse_summary?.ambiguities?.[0].note).toMatch(/entered by hand by Test CPA/);
    expect(await apFor(checking, NEXT)).toMatchObject({ statement_document_id: res.document.id, opening_balance_cents: 16282858, ending_balance_cents: 16831883, statement_end_date: "2026-12-31" });
    const logs = await store.list("audit_logs", { where: { subject_id: res.document.id, action: "document.manual_balances" } });
    expect(logs).toHaveLength(1);
    await expect(saveManualBalances(store, user, { documentId: res.document.id, statementEndDate: "2026-09-30", openingCents: 1, endingCents: 1 })).rejects.toThrow(/not in the statement month/);
  });

  it("stores card balances entered as amounts owed as negative balances", async () => {
    const res = await ingestUpload(store, user, base({ accountId: card.id, fileName: "card.pdf", mimeType: "application/pdf", bytes: PDF }));
    expect(res.document.doc_type).toBe("card_statement");
    await saveManualBalances(store, user, { documentId: res.document.id, statementEndDate: "2026-12-25", openingCents: 836742, endingCents: 512000 });
    expect(await apFor(card, NEXT)).toMatchObject({ opening_balance_cents: -836742, ending_balance_cents: -512000 });
  });

  it("foots hand-entered balances against CSV lines and never forces them", async () => {
    const noBalances = DECEMBER.split("\n")
      .map((l) => l.split(",").slice(0, 3).join(","))
      .join("\n");
    const res = await ingestUpload(store, user, base({ bytes: enc(noBalances) }));
    expect(res.outcome).toBe("needs_review");
    expect(res.notes.join(" ")).toMatch(/no opening or ending balance/);
    const off = await saveManualBalances(store, user, { documentId: res.document.id, statementEndDate: "2026-12-31", openingCents: 16282858, endingCents: 16831800 });
    expect(off.document.parse_summary).toMatchObject({ balances_foot: false, foot_variance_cents: -83, parser: "csv" });
    const ok = await saveManualBalances(store, user, { documentId: res.document.id, statementEndDate: "2026-12-31", openingCents: 16282858, endingCents: 16831883 });
    expect(ok.document.parse_status).toBe("parsed");
    expect(ok.document.parse_summary).toMatchObject({ balances_foot: true, foot_variance_cents: 0, ambiguities: [] });
  });
});

describe("PDF statements with Claude (mocked)", () => {
  const META = {
    account_last4: "4471",
    institution: "First Harbor Bank",
    statement_start_date: "2026-12-01",
    statement_end_date: "2026-12-31",
    opening_balance_cents: 16282858,
    ending_balance_cents: 16831883,
    page_count: 6,
    transaction_pages: [2, 3, 4, 5],
    notes: "",
    model: "claude-test",
  };
  const line = (page: number, date: string, cents: number, description: string, extra: Record<string, unknown> = {}) => ({
    page,
    posted_date: date,
    description,
    amount_cents: cents,
    running_balance_cents: null,
    check_number: null,
    ocr_flag: false,
    ocr_note: null,
    ...extra,
  });
  const FIRST = { lines: [line(2, "2026-12-01", -320000, "RENT"), line(3, "2026-12-03", 910025, "ROYALTY")], model: "claude-test" };
  const SECOND = { lines: [line(5, "2026-12-04", -41000, "CHECK 1051", { check_number: "1051", ocr_flag: true, ocr_note: "Amount could be 410.00 or 418.00." })], model: "claude-test" };
  const pdf = () => base({ fileName: "december.pdf", mimeType: "application/pdf", bytes: PDF });

  beforeEach(() => {
    llm.available = true;
    llm.meta.mockResolvedValue(META);
  });

  it("plans windows of about three transaction pages", () => {
    expect(planPageWindows({ page_count: 6, transaction_pages: [2, 3, 4, 5] })).toEqual([[2, 4], [5, 5]]);
    expect(planPageWindows({ page_count: 9, transaction_pages: [1, 2, 5, 6, 7, 8] })).toEqual([[1, 2], [5, 7], [8, 8]]);
    expect(planPageWindows({ page_count: 4, transaction_pages: [] })).toEqual([[1, 3], [4, 4]]);
    expect(statementWindow({ statement_close_day: 25 }, "2026-11")).toEqual({ start: "2026-10-26", end: "2026-11-25" });
  });

  it("reads the statement in resumable steps, survives a retryable error and finishes with a foot check", async () => {
    llm.pages.mockResolvedValueOnce(FIRST).mockRejectedValueOnce(new LlmError("Rate limited.", "rate_limited", true)).mockResolvedValueOnce(SECOND);

    const res = await ingestUpload(store, user, pdf());
    expect(res.outcome).toBe("queued");
    expect(res.document.parse_status).toBe("parsing");
    expect(res.job).toMatchObject({ kind: "parse_document", status: "queued", document_id: res.document.id });
    expect(res.job).not.toHaveProperty("cursor");
    const jobId = res.job!.id;

    // No budget left after the cover facts: the step stops and saves its place.
    let job = await stepParseJob(store, user, jobId, -1);
    expect(job).toMatchObject({ status: "running", total: 4, done: 1, attempts: 0 });
    expect(llm.pages).not.toHaveBeenCalled();

    // First window is read and saved, the second fails with a retryable error.
    job = await stepParseJob(store, user, jobId);
    expect(job).toMatchObject({ status: "running", done: 2, attempts: 1, error: "Rate limited." });
    expect(job.cursor?.processed_ids).toEqual(["2-4"]);
    // Nothing reaches the statement until every page is in.
    expect(await store.list("statement_lines", { where: { account_id: checking.id, period: NEXT } })).toEqual([]);

    job = await stepParseJob(store, user, jobId);
    expect(job).toMatchObject({ status: "done", done: 4, total: 4, attempts: 0, error: null });
    expect(llm.meta).toHaveBeenCalledTimes(1);
    expect(llm.pages).toHaveBeenCalledTimes(3);
    expect(llm.pages.mock.calls.map((c) => [c[4], c[5]])).toEqual([[2, 4], [5, 5], [5, 5]]);

    const lines = await store.list("statement_lines", { where: { account_id: checking.id, period: NEXT }, orderBy: "line_no" });
    expect(lines.map((l) => [l.line_no, l.amount_cents, l.ocr_flag])).toEqual([[1, -320000, false], [2, 910025, false], [3, -41000, true]]);
    expect(lines.every((l) => l.entity_id === vance.id)).toBe(true);
    const doc = (await store.get("documents", res.document.id))!;
    expect(doc.parse_status).toBe("needs_review");
    expect(doc.parse_summary).toMatchObject({
      line_count: 3,
      balances_foot: true,
      foot_variance_cents: 0,
      parser: "claude",
      model: "claude-test",
      ambiguities: [{ line_no: 3, note: "Amount could be 410.00 or 418.00." }],
    });
    expect(await apFor(checking, NEXT)).toMatchObject({ statement_document_id: doc.id, opening_balance_cents: 16282858, ending_balance_cents: 16831883 });
    // The CPA checks the flagged line against the PDF. A statement that foots can then be marked reviewed.
    expect((await markDocumentReviewed(store, user, doc.id)).document.parse_status).toBe("parsed");
    // A finished job is not run again.
    await stepParseJob(store, user, jobId);
    expect(llm.pages).toHaveBeenCalledTimes(3);
  });

  it("fails after three attempts, then resumes from the last finished window on retry", async () => {
    const down = () => new LlmError("Could not reach the Claude API.", "api", true);
    llm.pages.mockResolvedValueOnce(FIRST).mockRejectedValueOnce(down()).mockRejectedValueOnce(down()).mockRejectedValueOnce(down()).mockResolvedValueOnce(SECOND);
    const res = await ingestUpload(store, user, pdf());
    const jobId = res.job!.id;
    let job = await stepParseJob(store, user, jobId);
    expect(job).toMatchObject({ status: "running", attempts: 1 });
    job = await stepParseJob(store, user, jobId);
    expect(job).toMatchObject({ status: "running", attempts: 2 });
    job = await stepParseJob(store, user, jobId);
    expect(job).toMatchObject({ status: "failed", attempts: 3, error: "Could not reach the Claude API." });
    expect(await store.get("documents", res.document.id)).toMatchObject({ parse_status: "failed", parse_error: "Could not reach the Claude API." });

    job = await retryParseJob(store, user, jobId);
    expect(job).toMatchObject({ status: "queued", attempts: 0, error: null });
    expect(job.cursor?.processed_ids).toEqual(["2-4"]);
    job = await stepParseJob(store, user, jobId);
    expect(job.status).toBe("done");
    // The first window was read once: the retry did not pay for it again.
    expect(llm.pages.mock.calls.filter((c) => c[4] === 2)).toHaveLength(1);
    expect((await store.list("statement_lines", { where: { account_id: checking.id, period: NEXT } })).length).toBe(3);
  });

  it("stops at once on an error that a retry cannot fix", async () => {
    llm.meta.mockRejectedValueOnce(new LlmError("The Anthropic API key was rejected. Check ANTHROPIC_API_KEY.", "auth"));
    const res = await ingestUpload(store, user, pdf());
    const job = await stepParseJob(store, user, res.job!.id);
    expect(job).toMatchObject({ status: "failed", attempts: 1 });
    expect(job.error).toMatch(/API key was rejected/);
  });

  it("refuses a statement for another account before reading any page", async () => {
    llm.meta.mockResolvedValue({ ...META, account_last4: "9902" });
    const res = await ingestUpload(store, user, pdf());
    const job = await stepParseJob(store, user, res.job!.id);
    expect(job.status).toBe("failed");
    expect(job.error).toMatch(/account ending 9902, but it was uploaded to .*Operating Checking \.\.\.4471/);
    expect(llm.pages).not.toHaveBeenCalled();
    expect(await store.list("statement_lines", { where: { account_id: checking.id, period: NEXT } })).toEqual([]);
    // A failed read does not block uploading the file again.
    llm.meta.mockResolvedValue(META);
    const again = await ingestUpload(store, user, pdf());
    expect(again.document.id).toBe(res.document.id);
    expect(again.outcome).toBe("queued");
  });

  it("reports a PDF statement that does not foot", async () => {
    llm.meta.mockResolvedValue({ ...META, ending_balance_cents: 16831884 });
    llm.pages.mockResolvedValueOnce(FIRST).mockResolvedValueOnce({ ...SECOND, lines: [line(5, "2026-12-04", -41000, "CHECK 1051")] });
    const res = await ingestUpload(store, user, pdf());
    const job = await stepParseJob(store, user, res.job!.id);
    expect(job.status).toBe("done");
    const doc = (await store.get("documents", res.document.id))!;
    expect(doc.parse_status).toBe("needs_review");
    expect(doc.parse_summary).toMatchObject({ balances_foot: false, foot_variance_cents: 1 });
  });

  it("reads facts from a supporting PDF and stores other files as they are", async () => {
    llm.facts.mockResolvedValue({ kind: "invoice", party: "Tessellate Design", doc_date: "2026-11-20", total_cents: 60000, summary: "Invoice for tour poster layout.", model: "claude-test" });
    const invoice = await ingestUpload(store, user, base({ accountId: null, period: P, docType: "invoice", fileName: "invoice.pdf", mimeType: "application/pdf", bytes: PDF }));
    expect(invoice.document.parse_status).toBe("parsed");
    expect(invoice.document.parse_summary).toEqual({
      parser: "claude",
      model: "claude-test",
      facts: { kind: "invoice", party: "Tessellate Design", doc_date: "2026-11-20", total_cents: 60000, summary: "Invoice for tour poster layout." },
    });
    const shot = await ingestUpload(store, user, base({ accountId: null, period: null, docType: "screenshot", fileName: "shot.png", mimeType: "image/png", bytes: enc("png-bytes") }));
    expect(shot.document.parse_status).toBe("not_applicable");
    expect(shot.document.storage_path).toContain("/undated/");
    expect(llm.facts).toHaveBeenCalledTimes(1);
  });
});
