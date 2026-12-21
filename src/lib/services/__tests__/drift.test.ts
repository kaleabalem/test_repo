import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionUser } from "@/lib/auth";
import { MemoryStore } from "@/lib/db/memory-store";
import type { Account, AccountPeriod, Entity, HygieneAlert, QboTransaction } from "@/lib/db/types";
import { fingerprintRegister } from "@/lib/engine/tieout";
import { formatDate, hasEmDash } from "@/lib/format";
import { ingestUpload } from "@/lib/ingest/pipeline";
import { buildDemoDataset } from "@/lib/seed/demo";

import { setReconStatus } from "../batches";
import { buildRegisterSnapshot, checkDrift, parseRegisterSnapshot, registerSnapshotPath } from "../drift";

const USER: SessionUser = { id: "u1", email: "cpa@zema.example", name: "Test CPA", role: "principal" };
const P = "2026-11";
const enc = (text: string) => new TextEncoder().encode(text);

let store: MemoryStore;
let entity: Entity;
let account: Account;
let ap: AccountPeriod;

const registerOnFile = () => store.list("qbo_transactions", { where: { account_id: account.id, period: P }, orderBy: "txn_date" });
const driftAlerts = () => store.list("hygiene_alerts", { where: { account_id: account.id, kind: "closed_period_drift" } });
const lastReconAudit = async () => (await store.list("audit_logs", { where: { action: "recon.status", subject_id: ap.id } })).at(-1)!;
const byAmount = (rows: QboTransaction[], cents: number) => rows.find((t) => t.amount_cents === cents)!;

/** Verify the month the way the CPA does: a typed $0.00 Difference with no adjustment. */
const verify = () => setReconStatus(store, USER, ap.id, "verified", { difference_cents: 0, no_adjustment: true });

/** Run the check for the entity and return the one alert it raised for the account. */
async function raise(): Promise<HygieneAlert> {
  const result = await checkDrift(store, USER, [entity.id]);
  expect(result).toMatchObject({ drifted: 1, raised: 1 });
  const alerts = await driftAlerts();
  expect(alerts).toHaveLength(1);
  return alerts[0];
}

/** The wording from before snapshots, used whenever the alert cannot name rows: counts and net, then the instruction. */
const COUNTS_ONLY =
  /^Larkspur Business Checking \.\.\.6034 for November 2026 was verified at \$0\.00 on [A-Z][a-z]{2} \d{1,2}, \d{4} by .+?\. The QBO register on file for that month no longer matches the one that was reconciled: it held 9 rows netting \S+ then, and holds 9 rows netting \S+ now, a net change of \(\$123\.45\)\. A reconciled month was changed afterwards\. Find the edited, added or removed rows in QBO and restore the month to what was reconciled\. Never absorb the difference in the current month\.$/;

beforeEach(async () => {
  store = new MemoryStore(buildDemoDataset("2026-12-21"));
  entity = (await store.list("entities")).find((e) => e.name === "Larkspur Design Co. LLC")!;
  account = (await store.list("accounts", { where: { entity_id: entity.id } })).find((a) => a.name === "Business Checking")!;
  ap = (await store.find("account_periods", { account_id: account.id, period: P }))!;
  expect(ap.recon_status).toBe("verified");
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Put the seeded month back to Ready, as it was before the CPA signed it off. */
async function reopen(): Promise<void> {
  await store.update("account_periods", ap.id, { recon_status: "ready", recon_verified_at: null, recon_verified_by: null, qbo_fingerprint: null });
}

describe("register snapshot at verification", () => {
  it("stores the reconciled register next to the fingerprint, with only the fields the comparison reads", async () => {
    await reopen();
    const path = `snapshots/${entity.id}/${ap.id}.json`;
    expect(registerSnapshotPath(entity.id, ap.id)).toBe(path);
    expect(await store.getFile(path)).toBeNull();
    const put = vi.spyOn(store, "putFile");

    const verified = await verify();
    expect(verified.recon_status).toBe("verified");
    expect(put).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledWith(path, expect.any(Uint8Array), "application/json");

    const register = await store.list("qbo_transactions", { where: { account_id: account.id, period: P } });
    expect(register).toHaveLength(9);
    const raw = JSON.parse(new TextDecoder().decode((await store.getFile(path))!)) as Record<string, unknown>;
    expect(Object.keys(raw).sort()).toEqual(["account_period_id", "rows", "verified_at", "version"]);
    expect(raw).toMatchObject({ version: 1, account_period_id: ap.id, verified_at: verified.recon_verified_at });
    // Exactly these six fields per row: no memo, no document, no row id.
    expect(raw.rows).toEqual(
      register.map(({ row_ref, txn_date, amount_cents, category, is_voided, payee }) => ({ row_ref, txn_date, amount_cents, category, is_voided, payee })),
    );
    // The snapshot is the register the fingerprint was taken from.
    const snapshot = parseRegisterSnapshot((await store.getFile(path))!)!;
    expect(fingerprintRegister(snapshot.rows)).toBe(verified.qbo_fingerprint);
    expect(verified.qbo_fingerprint).toBe(fingerprintRegister(register));
    expect((await lastReconAudit()).detail).toMatchObject({ register_rows: 9, register_snapshot_stored: true });
  });

  it("masks an identifier in a payee before it is stored", () => {
    const row = { row_ref: "TD-1", txn_date: "2026-11-03", amount_cents: -500, category: "Bank Fees", is_voided: false, payee: "WIRE TO 000123456789" };
    const withMemo = { ...row, memo: "not kept" };
    const snapshot = buildRegisterSnapshot("ap1", "2026-12-01T12:00:00.000Z", [withMemo]);
    expect(snapshot.rows).toEqual([{ ...row, payee: "WIRE TO ...6789" }]);
  });

  it("still verifies when the snapshot cannot be stored, and the alert falls back to counts", async () => {
    await reopen();
    vi.spyOn(store, "putFile").mockRejectedValue(new Error("Storage upload failed: the bucket is unavailable"));
    const verified = await verify();
    expect(verified).toMatchObject({ recon_status: "verified", recon_verified_by: "Test CPA" });
    expect(verified.qbo_fingerprint).toBe(fingerprintRegister(await registerOnFile()));
    expect(await store.getFile(registerSnapshotPath(entity.id, ap.id))).toBeNull();
    expect((await lastReconAudit()).detail).toMatchObject({ register_snapshot_stored: false });

    const row = byAmount(await registerOnFile(), -420000);
    await store.update("qbo_transactions", row.id, { amount_cents: row.amount_cents - 12345 });
    const alert = await raise();
    expect(alert.detail).toMatch(COUNTS_ONLY);
    expect(alert.qbo_transaction_ids).toEqual([]);
  });
});

describe("checkDrift with a snapshot on file", () => {
  beforeEach(async () => {
    await reopen();
    await verify();
  });

  it("raises one alert that names both rows and both changes, once", async () => {
    const signedOff = (await store.get("account_periods", ap.id))!;
    const register = await registerOnFile();
    const rent = byAmount(register, -420000);
    const insurance = byAmount(register, -64000);
    expect(insurance.category).toBe("Insurance");
    await store.update("qbo_transactions", rent.id, { amount_cents: rent.amount_cents - 12345 });
    await store.update("qbo_transactions", insurance.id, { category: "Somewhere Else" });

    const alert = await raise();
    expect(alert).toMatchObject({ entity_id: entity.id, period: P, severity: "critical", status: "open", amount_cents: -12345 });
    expect(alert.title).toBe("Business Checking ...6034: Nov 2026 changed after it was reconciled");
    expect(alert.detail).toContain("a net change of ($123.45). 2 rows changed, shown as reconciled value to current value. QBO row ");
    expect(alert.detail).toContain(`QBO row ${rent.row_ref}, ${formatDate(rent.txn_date)}: amount ($4,200.00) to ($4,323.45).`);
    expect(alert.detail).toContain(`QBO row ${insurance.row_ref}, ${formatDate(insurance.txn_date)}: category "Insurance" to "Somewhere Else".`);
    expect(alert.detail).not.toContain("more.");
    // The instruction is the same as before.
    expect(alert.detail.endsWith("Find the edited, added or removed rows in QBO and restore the month to what was reconciled. Never absorb the difference in the current month.")).toBe(true);
    expect(hasEmDash(alert.title)).toBe(false);
    expect(hasEmDash(alert.detail)).toBe(false);
    // The two rows are cited, so the alert shows them as row references.
    expect([...alert.qbo_transaction_ids].sort()).toEqual([rent.id, insurance.id].sort());

    // The check raises an alert and nothing else: the verified month keeps its figures.
    expect(await store.get("account_periods", ap.id)).toEqual(signedOff);
    // A month with an open alert is not raised again.
    expect(await checkDrift(store, USER, [entity.id])).toMatchObject({ drifted: 1, raised: 0 });
    expect(await driftAlerts()).toHaveLength(1);
  });

  it("names added and removed rows, cites only rows still on file, and keeps dashes out", async () => {
    const register = await registerOnFile();
    const fee = byAmount(register, -2500);
    const insurance = byAmount(register, -64000);
    await store.remove("qbo_transactions", { id: fee.id });
    await store.update("qbo_transactions", insurance.id, { category: "Insurance \u2013 Liability" });
    const [added] = await store.insert("qbo_transactions", [
      { entity_id: entity.id, account_id: account.id, period: P, row_ref: "TD-9001", txn_date: `${P}-22`, amount_cents: -9900, payee: "Late Entry Co" },
    ]);

    const alert = await raise();
    expect(alert.detail).toContain("3 rows changed, shown as reconciled value to current value.");
    expect(alert.detail).toContain(`QBO row ${fee.row_ref}, ${formatDate(fee.txn_date)}: removed, ${fee.payee} ($25.00).`);
    expect(alert.detail).toContain("QBO row TD-9001, Nov 22: added, Late Entry Co ($99.00).");
    expect(alert.detail).toContain(`QBO row ${insurance.row_ref}, ${formatDate(insurance.txn_date)}: category "Insurance" to "Insurance, Liability".`);
    expect(hasEmDash(alert.detail)).toBe(false);
    expect([...alert.qbo_transaction_ids].sort()).toEqual([insurance.id, added.id].sort());
  });

  it("lists eight rows and counts the rest", async () => {
    const register = await registerOnFile();
    for (const t of register) await store.update("qbo_transactions", t.id, { amount_cents: t.amount_cents - 100 });
    const alert = await raise();
    expect(alert.detail).toContain("9 rows changed, shown as reconciled value to current value.");
    expect(alert.detail.match(/QBO row /g)).toHaveLength(8);
    expect(alert.detail).toContain(" And 1 more. A reconciled month was changed afterwards.");
    expect(alert.qbo_transaction_ids).toHaveLength(8);
  });

  const UNUSABLE: [string, (stored: Record<string, unknown>) => Uint8Array][] = [
    ["is not JSON", () => enc("{ this is not json")],
    ["is empty", () => new Uint8Array()],
    ["is another version", (s) => enc(JSON.stringify({ ...s, version: 2 }))],
    ["has a row without an amount", (s) => enc(JSON.stringify({ ...s, rows: [{ row_ref: "TD-1", txn_date: "2026-11-03" }] }))],
    ["belongs to another account period", (s) => enc(JSON.stringify({ ...s, account_period_id: "someone-else" }))],
    ["is not the register the fingerprint was taken from", (s) => enc(JSON.stringify({ ...s, rows: (s.rows as unknown[]).slice(1) }))],
  ];

  it.each(UNUSABLE)("falls back to counts when the snapshot %s", async (_what, corrupt) => {
    const path = registerSnapshotPath(entity.id, ap.id);
    const stored = JSON.parse(new TextDecoder().decode((await store.getFile(path))!)) as Record<string, unknown>;
    await store.putFile(path, corrupt(stored));

    const rent = byAmount(await registerOnFile(), -420000);
    await store.update("qbo_transactions", rent.id, { amount_cents: rent.amount_cents - 12345 });
    const alert = await raise();
    expect(alert.detail).toMatch(COUNTS_ONLY);
    expect(alert.detail).not.toContain("QBO row ");
    expect(alert.qbo_transaction_ids).toEqual([]);
    expect(alert.amount_cents).toBe(-12345);
  });

  it("falls back to counts when the snapshot cannot be read at all", async () => {
    vi.spyOn(store, "getFile").mockRejectedValue(new Error("Storage is unavailable"));
    const rent = byAmount(await registerOnFile(), -420000);
    await store.update("qbo_transactions", rent.id, { amount_cents: rent.amount_cents - 12345 });
    expect((await raise()).detail).toMatch(COUNTS_ONLY);
  });
});

describe("checkDrift without a snapshot", () => {
  it("keeps the wording for months verified before snapshots were kept, such as the seeded ones", async () => {
    expect(await store.getFile(registerSnapshotPath(entity.id, ap.id))).toBeNull();
    const rent = byAmount(await registerOnFile(), -420000);
    await store.update("qbo_transactions", rent.id, { amount_cents: rent.amount_cents - 12345 });

    const alert = await raise();
    expect(alert.detail).toMatch(COUNTS_ONLY);
    expect(alert.detail).not.toContain("QBO row ");
    expect(alert.qbo_transaction_ids).toEqual([]);
    expect(hasEmDash(alert.detail)).toBe(false);
    expect(await store.get("account_periods", ap.id)).toEqual(ap);
  });

  it("never reads another entity's snapshot folder", async () => {
    const get = vi.spyOn(store, "getFile");
    const rent = byAmount(await registerOnFile(), -420000);
    await store.update("qbo_transactions", rent.id, { amount_cents: rent.amount_cents - 12345 });
    await raise();
    expect(get.mock.calls.map(([path]) => path)).toEqual([`snapshots/${entity.id}/${ap.id}.json`]);
  });
});

describe("a register upload for a verified month", () => {
  it("raises an alert that names the rows a later export changed", async () => {
    const vance = (await store.list("entities")).find((e) => e.name === "Vance Music LLC")!;
    const checking = (await store.list("accounts", { where: { entity_id: vance.id } })).find((a) => a.name === "Operating Checking")!;
    const october = readFileSync(path.join(process.cwd(), "samples", "Vance-Music-LLC_Operating-Checking-4471_2026-11_qbo-transaction-detail.csv"), "utf8").replace(
      /,11\/(\d\d)\/2026/g,
      ",10/$1/2026",
    );
    const upload = (text: string, fileName: string) =>
      ingestUpload(store, USER, {
        clientId: vance.client_id,
        entityId: vance.id,
        accountId: checking.id,
        period: "2026-10",
        docType: "qbo_transaction_detail",
        fileName,
        mimeType: "text/csv",
        bytes: enc(text),
      });

    // Put the October register on file, then sign the month off against it the way the CPA does.
    await upload(october, "detail.csv");
    await store.remove("hygiene_alerts", { account_id: checking.id, kind: "closed_period_drift" });
    const oct = (await store.find("account_periods", { account_id: checking.id, period: "2026-10" }))!;
    await store.update("account_periods", oct.id, { recon_status: "ready", recon_verified_at: null, recon_verified_by: null, qbo_fingerprint: null });
    await setReconStatus(store, USER, oct.id, "verified", { difference_cents: 0, no_adjustment: true });

    // A later export: one closed row recategorized, another changed by $100.00.
    const edited = october.replace('Legal & Professional,C,"-2,100.00"', 'Office Supplies,C,"-2,100.00"').replace("Insurance,C,-640.00", "Insurance,C,-740.00");
    expect(edited).not.toBe(october);
    await upload(edited, "detail-later.csv");

    const alerts = await store.list("hygiene_alerts", { where: { account_id: checking.id, period: "2026-10", kind: "closed_period_drift" } });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ entity_id: vance.id, severity: "critical", status: "open", amount_cents: -10000 });
    expect(alerts[0].detail).toContain("2 rows changed, shown as reconciled value to current value.");
    expect(alerts[0].detail).toContain(', Oct 1: category "Legal & Professional" to "Office Supplies".');
    expect(alerts[0].detail).toContain(", Oct 6: amount ($640.00) to ($740.00).");
    expect(alerts[0].qbo_transaction_ids).toHaveLength(2);
    expect(hasEmDash(alerts[0].detail)).toBe(false);
  });
});
