import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionUser } from "@/lib/auth";
import { MemoryStore } from "@/lib/db/memory-store";
import type { Account, AccountPeriod } from "@/lib/db/types";
import { buildDemoDataset } from "@/lib/seed/demo";

// The actions get their user, store and scope from request-bound helpers. Tests hand
// them a seeded in-memory store that never touches disk, and a fixed month in scope.
const holder = vi.hoisted(() => ({ store: null as unknown, user: null as unknown, period: "2026-11" }));

vi.mock("@/lib/action", () => ({
  runAction: async (fn: (ctx: { user: unknown; store: unknown }) => Promise<{ message?: string; data?: unknown } | void>) => {
    try {
      const res = await fn({ user: holder.user, store: holder.store });
      return { ok: true, message: res?.message, data: res?.data };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Something went wrong." };
    }
  },
}));

async function fakeWorkspace() {
  const store = holder.store as MemoryStore;
  const [entities, accounts, settings] = await Promise.all([store.list("entities"), store.list("accounts"), store.list("app_settings")]);
  const includedEntities = entities.filter((e) => !e.is_excluded);
  const ids = new Set(includedEntities.map((e) => e.id));
  return {
    scope: { clientId: null, period: holder.period },
    settings: settings[0],
    includedEntities,
    includedAccounts: accounts.filter((a) => ids.has(a.entity_id) && !a.is_excluded && a.is_active),
    entityIds: [...ids],
  };
}
vi.mock("@/lib/data", () => ({ loadWorkspace: fakeWorkspace }));
vi.mock("@/lib/close-data", () => ({
  loadCloseSnapshot: async () => {
    const ws = await fakeWorkspace();
    const accountPeriods = await (holder.store as MemoryStore).list("account_periods", { where: { entity_id: ws.entityIds } });
    return { ws, accountPeriods };
  },
}));

import {
  acknowledgeAlertAction,
  askForLeadsAction,
  checkDriftAction,
  resolveAlertAction,
  runAllReadyAction,
  runTieoutAction,
  startClassifyAction,
  updateTieoutInputsAction,
} from "../actions";

const USER: SessionUser = { id: "u1", email: "cpa@zema.example", name: "Test CPA", role: "principal" };
const P = "2026-11";

let store: MemoryStore;

async function find(entityName: string, accountName: string): Promise<{ account: Account; ap: AccountPeriod }> {
  const entity = (await store.list("entities")).find((e) => e.name === entityName)!;
  const account = (await store.list("accounts", { where: { entity_id: entity.id } })).find((a) => a.name === accountName)!;
  const ap = (await store.find("account_periods", { account_id: account.id, period: P }))!;
  return { account, ap };
}
const auditOf = (action: string) => store.list("audit_logs", { where: { action } });

beforeEach(() => {
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
  store = new MemoryStore(buildDemoDataset("2026-12-21"));
  holder.store = store;
  holder.user = USER;
  holder.period = P;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("runTieoutAction", () => {
  it("re-runs Vance Music Operating Checking and unexplained stays $0.00", async () => {
    const { ap } = await find("Vance Music LLC", "Operating Checking");
    expect(ap.unexplained_cents).toBe(0);
    const res = await runTieoutAction(ap.id);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data).toMatchObject({ matched: 14, amount_mismatch: 1, missing: 19, qbo_only: 2, unexplained_cents: 0 });
    expect(res.message).toBe("14 matched, 1 amount mismatch, 19 missing from QBO, 2 in QBO only. Unexplained $0.00.");
    expect((await store.get("account_periods", ap.id))!.unexplained_cents).toBe(0);
  });

  it("keeps the $250.00 on Vance Touring Main Checking: nothing is plugged", async () => {
    const { ap } = await find("Vance Touring LLC", "Main Checking");
    const res = await runTieoutAction(ap.id);
    expect(res.ok && res.data?.unexplained_cents).toBe(25000);
    expect((await store.get("account_periods", ap.id))!.unexplained_cents).toBe(25000);
  });

  it("refuses to replace the result of a verified month", async () => {
    const { ap } = await find("Vance Music LLC", "Reserve Savings");
    expect(ap.recon_status).toBe("verified");
    const before = await store.list("reconciliation_matches", { where: { account_period_id: ap.id } });
    const res = await runTieoutAction(ap.id);
    expect(res).toMatchObject({ ok: false });
    expect(!res.ok && res.error).toMatch(/verified/);
    expect(await store.list("reconciliation_matches", { where: { account_period_id: ap.id } })).toEqual(before);
    expect((await store.get("account_periods", ap.id))!.tieout_run_at).toBe(ap.tieout_run_at);
  });
});

describe("runAllReadyAction", () => {
  it("runs every account with a statement and a QBO balance, and leaves the rest alone", async () => {
    const verifiedBefore = await store.list("account_periods", { where: { period: P, recon_status: "verified" } });
    const tourCard = await find("Vance Touring LLC", "Tour Card");
    const reyes = await find("Reyes Sound LLC", "Operating Checking");
    expect(reyes.ap.tieout_run_at).toBeNull();

    const res = await runAllReadyAction();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data).toMatchObject({ ran: 4, failed: 0 });
    expect(res.data!.tied + res.data!.open).toBe(4);
    expect(res.message).toMatch(/^Ran 4 tie-outs for Nov 2026: /);

    // Run for the first time.
    expect((await store.get("account_periods", reyes.ap.id))!.tieout_run_at).not.toBeNull();
    // No QBO balance: not ready, so not touched.
    expect((await store.get("account_periods", tourCard.ap.id))!.tieout_run_at).toBe(tourCard.ap.tieout_run_at);
    // Verified months are never re-run.
    for (const ap of verifiedBefore) expect(await store.get("account_periods", ap.id)).toEqual(ap);
    // The unexplained amount survives a bulk run to the cent.
    const touring = await find("Vance Touring LLC", "Main Checking");
    expect(touring.ap.unexplained_cents).toBe(25000);
    expect(res.data!.open).toBeGreaterThanOrEqual(1);
  });
});

describe("updateTieoutInputsAction", () => {
  it("saves the cutoff, audits before and after, and changes no match", async () => {
    const { ap } = await find("Vance Music LLC", "Operating Checking");
    const matches = await store.list("reconciliation_matches", { where: { account_period_id: ap.id } });
    const res = await updateTieoutInputsAction(ap.id, { feedCutoffDate: "2026-11-19", qboBalance: "190,634.30" });
    expect(res).toMatchObject({ ok: true, data: { changed: true, rerun: true } });
    expect(res.ok && res.message).toMatch(/Run the tie-out again/);

    const after = (await store.get("account_periods", ap.id))!;
    expect(after.feed_cutoff_date).toBe("2026-11-19");
    expect(after.qbo_balance_cents).toBe(ap.qbo_balance_cents);
    expect(after.unexplained_cents).toBe(0);
    expect(await store.list("reconciliation_matches", { where: { account_period_id: ap.id } })).toEqual(matches);

    const [log] = await auditOf("tieout.cutoff");
    expect(log).toMatchObject({ actor: "Test CPA", subject_id: ap.id, subject_type: "account_period" });
    expect(log.detail).toMatchObject({ before: { feed_cutoff_date: "2026-11-21" }, after: { feed_cutoff_date: "2026-11-19" } });
  });

  it("recomputes the stored unexplained amount when the QBO balance changes, to the cent", async () => {
    const { ap } = await find("Vance Music LLC", "Operating Checking");
    const res = await updateTieoutInputsAction(ap.id, { feedCutoffDate: "2026-11-21", qboBalance: "190,634.29" });
    expect(res.ok).toBe(true);
    const after = (await store.get("account_periods", ap.id))!;
    expect(after.qbo_balance_cents).toBe(19063429);
    // The statement did not change, so one cent less in QBO is one cent unexplained.
    expect(after.unexplained_cents).toBe(1);
  });

  it("stores what is owed on a card as a negative balance", async () => {
    const { ap, account } = await find("Vance Music LLC", "Business Card");
    expect(account.account_type).toBe("credit_card");
    expect(ap.qbo_balance_cents).toBe(-310389);
    const same = await updateTieoutInputsAction(ap.id, { feedCutoffDate: ap.feed_cutoff_date ?? "", qboBalance: "3,103.89" });
    expect(same).toMatchObject({ ok: true, data: { changed: false } });
    const res = await updateTieoutInputsAction(ap.id, { feedCutoffDate: ap.feed_cutoff_date ?? "", qboBalance: "3,203.89" });
    expect(res.ok).toBe(true);
    expect((await store.get("account_periods", ap.id))!.qbo_balance_cents).toBe(-320389);
  });

  it("rejects a bad date, a bad amount, a blanked balance and a verified month", async () => {
    const { ap } = await find("Vance Music LLC", "Operating Checking");
    const bad = [
      await updateTieoutInputsAction(ap.id, { feedCutoffDate: "2026-02-30", qboBalance: "190,634.30" }),
      await updateTieoutInputsAction(ap.id, { feedCutoffDate: "2026-11-21", qboBalance: "about 190k" }),
      await updateTieoutInputsAction(ap.id, { feedCutoffDate: "2026-11-21", qboBalance: "" }),
      await updateTieoutInputsAction((await find("Vance Music LLC", "Reserve Savings")).ap.id, { feedCutoffDate: "2026-11-01", qboBalance: "1.00" }),
    ];
    for (const res of bad) expect(res.ok).toBe(false);
    expect(await store.get("account_periods", ap.id)).toEqual(ap);
    expect(await auditOf("tieout.cutoff")).toHaveLength(0);
  });
});

describe("alert actions", () => {
  it("acknowledges, then resolves with a required note, and never deletes the alert", async () => {
    const { account } = await find("Vance Touring LLC", "Main Checking");
    const total = (await store.list("hygiene_alerts")).length;
    const alert = (await store.list("hygiene_alerts", { where: { account_id: account.id, kind: "closed_period_drift" } }))[0];
    expect(alert.status).toBe("open");

    expect(await acknowledgeAlertAction(alert.id)).toMatchObject({ ok: true });
    expect((await store.get("hygiene_alerts", alert.id))!.status).toBe("acknowledged");
    expect(await acknowledgeAlertAction(alert.id)).toMatchObject({ ok: false });

    expect(await resolveAlertAction(alert.id, "  ")).toMatchObject({ ok: false });
    expect((await store.get("hygiene_alerts", alert.id))!.status).toBe("acknowledged");

    expect(await resolveAlertAction(alert.id, "Restored the October payment to 14,200.00 in QBO.")).toMatchObject({ ok: true });
    const resolved = (await store.get("hygiene_alerts", alert.id))!;
    expect(resolved).toMatchObject({ status: "resolved", resolved_note: "Restored the October payment to 14,200.00 in QBO." });
    expect(await store.list("hygiene_alerts")).toHaveLength(total);

    expect(await auditOf("alert.acknowledge")).toHaveLength(1);
    const [log] = await auditOf("alert.resolve");
    expect(log).toMatchObject({ subject_id: alert.id, entity_id: alert.entity_id });
    expect(log.detail).toMatchObject({ note: "Restored the October payment to 14,200.00 in QBO.", was: "acknowledged" });
  });

  it("resolving an alert does not change the unexplained amount", async () => {
    const { account, ap } = await find("Vance Touring LLC", "Main Checking");
    const alert = (await store.list("hygiene_alerts", { where: { account_id: account.id, kind: "closed_period_drift" } }))[0];
    await resolveAlertAction(alert.id, "Looked into it.");
    expect((await store.get("account_periods", ap.id))!.unexplained_cents).toBe(25000);
  });
});

describe("checkDriftAction", () => {
  it("compares the verified months that have a register on file and flags none in the seed", async () => {
    const before = (await store.list("hygiene_alerts")).length;
    const res = await checkDriftAction();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data).toMatchObject({ checked: 4, drifted: 0, raised: 0, notComparable: 92 });
    expect(res.message).toBe(
      "Checked 4 closed months: none changed since they were reconciled. 92 verified months have no QBO register on file and could not be compared.",
    );
    expect(await store.list("hygiene_alerts")).toHaveLength(before);
    expect(await auditOf("drift.check")).toHaveLength(1);
  });

  it("raises one critical alert when a verified month is edited afterwards, and only once", async () => {
    const { account, ap } = await find("Vance Music LLC", "Reserve Savings");
    const [row] = await store.list("qbo_transactions", { where: { account_id: account.id, period: P } });
    await store.update("qbo_transactions", row.id, { amount_cents: row.amount_cents - 12345 });

    const first = await checkDriftAction();
    expect(first.ok && first.data).toMatchObject({ checked: 4, drifted: 1, raised: 1 });
    const alerts = await store.list("hygiene_alerts", { where: { account_id: account.id, kind: "closed_period_drift" } });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ severity: "critical", status: "open", period: P, entity_id: account.entity_id, amount_cents: -12345 });
    expect(alerts[0].title).toBe("Reserve Savings ...9902: Nov 2026 changed after it was reconciled");
    expect(alerts[0].detail).toContain("Reserve Savings ...9902 for November 2026 was verified at $0.00 on ");
    expect(alerts[0].detail).toContain("a net change of ($123.45)");
    expect(alerts[0].detail).toContain("restore the month to what was reconciled");
    expect(alerts[0].detail).toContain("Never absorb the difference in the current month.");
    expect(alerts[0].detail).not.toMatch(/[\u2013\u2014]/);
    // The check raises an alert and nothing else: the verified month keeps its figures.
    expect(await store.get("account_periods", ap.id)).toEqual(ap);

    const second = await checkDriftAction();
    expect(second.ok && second.data).toMatchObject({ drifted: 1, raised: 0 });
    expect(second.ok && second.message).toMatch(/1 already has an open alert/);
    expect(await store.list("hygiene_alerts", { where: { account_id: account.id, kind: "closed_period_drift" } })).toHaveLength(1);

    // Acknowledged still counts as handled. Resolved does not: if the month is still wrong, it is raised again.
    await acknowledgeAlertAction(alerts[0].id);
    expect((await checkDriftAction()).ok && (await store.list("hygiene_alerts", { where: { account_id: account.id, kind: "closed_period_drift" } })).length).toBe(1);
    await resolveAlertAction(alerts[0].id, "Thought it was fixed.");
    const again = await checkDriftAction();
    expect(again.ok && again.data).toMatchObject({ drifted: 1, raised: 1 });
  });

  it("catches an edit that nets to zero (a changed category)", async () => {
    const { account } = await find("Vance Music LLC", "Reserve Savings");
    const [row] = await store.list("qbo_transactions", { where: { account_id: account.id, period: P } });
    await store.update("qbo_transactions", row.id, { category: "Somewhere Else" });
    const res = await checkDriftAction();
    expect(res.ok && res.data).toMatchObject({ drifted: 1, raised: 1 });
    const [alert] = await store.list("hygiene_alerts", { where: { account_id: account.id, kind: "closed_period_drift" } });
    expect(alert.amount_cents).toBeNull();
    expect(alert.detail).toContain("are unchanged, so a row's date, category or reference was edited");
  });
});

describe("Claude actions without a key", () => {
  it("say what is missing instead of calling Claude", async () => {
    const { ap } = await find("Vance Touring LLC", "Main Checking");
    const usage = await store.list("llm_usage");
    const jobs = await store.list("jobs");
    const leads = await askForLeadsAction(ap.id);
    expect(leads).toMatchObject({ ok: false });
    expect(!leads.ok && leads.error).toMatch(/ANTHROPIC_API_KEY/);
    const job = await startClassifyAction(ap.id);
    expect(job).toMatchObject({ ok: false });
    expect(!job.ok && job.error).toMatch(/ANTHROPIC_API_KEY/);
    expect(await store.list("llm_usage")).toEqual(usage);
    expect(await store.list("jobs")).toEqual(jobs);
  });
});
