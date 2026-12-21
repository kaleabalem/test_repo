import { describe, expect, it } from "vitest";

import { withDefaults } from "@/lib/db/defaults";
import type { Account, AccountPeriod, Client, Entity } from "@/lib/db/types";

import { buildMatrix, trackedFrom, type MatrixInput } from "./model";

const TODAY = "2026-12-21";
const TZ = "America/New_York";

const client: Client = withDefaults("clients", { id: "c1", name: "Test Artist", code: "TA" });
const music: Entity = withDefaults("entities", { id: "e1", client_id: "c1", name: "Test Music LLC", short_name: "Test Music" });
const touring: Entity = withDefaults("entities", { id: "e2", client_id: "c1", name: "Test Touring LLC", short_name: "Test Touring" });
const trust: Entity = withDefaults("entities", {
  id: "e3",
  client_id: "c1",
  name: "Test Blocked Trust",
  short_name: "Blocked Trust",
  is_excluded: true,
  exclusion_reason: "Held by the trustee.",
});

const account = (id: string, entityId: string, over: Partial<Account> = {}): Account =>
  withDefaults("accounts", {
    id,
    entity_id: entityId,
    name: `Account ${id}`,
    account_mask: "4471",
    statement_close_day: 31,
    created_at: "2026-01-05T12:00:00.000Z",
    ...over,
  });

const checking = account("a1", "e1", { name: "Operating Checking" });
const card = account("a2", "e1", { name: "Business Card", account_mask: "2055", statement_close_day: 25 });
const tour = account("a3", "e2", { name: "Tour Checking", account_mask: "1476" });
const closed = account("a4", "e1", { name: "Old Savings", account_mask: "9902", is_active: false });
const personal = account("a5", "e1", {
  name: "Personal Card",
  account_mask: "7754",
  is_excluded: true,
  exclusion_reason: "Personal spending, not the LLC.",
});
const trustAccount = account("a6", "e3", { name: "Trust Checking", account_mask: "5520" });

const ap = (accountId: string, entityId: string, period: string, over: Partial<AccountPeriod> = {}): AccountPeriod =>
  withDefaults("account_periods", { id: `ap-${accountId}-${period}`, account_id: accountId, entity_id: entityId, period, ...over });

const sent = (accountId: string, entityId: string, period: string) =>
  ap(accountId, entityId, period, {
    status: "package_sent",
    ending_balance_cents: 100_000,
    recon_status: "verified",
    recon_verified_at: `${period}-28T15:00:00.000Z`,
    recon_verified_by: "Demo CPA",
  });

const accountPeriods: AccountPeriod[] = [
  // Checking: on record from September. November has a statement and a variance.
  sent("a1", "e1", "2026-09"),
  sent("a1", "e1", "2026-10"),
  ap("a1", "e1", "2026-11", { status: "tied_out", ending_balance_cents: 250_000, unexplained_cents: 4_210, recon_due_on: "2026-12-10" }),
  // Card: reconciled in November, nothing uploaded for December yet (closed Dec 25).
  sent("a2", "e1", "2026-10"),
  ap("a2", "e1", "2026-11", { status: "reconciled", ending_balance_cents: -90_000, recon_status: "verified" }),
  // Touring: statement never uploaded for November.
  sent("a3", "e2", "2026-10"),
  ap("a3", "e2", "2026-11", { status: "not_started", recon_due_on: "2026-12-10" }),
  // Rows on excluded and inactive accounts must never be counted.
  sent("a4", "e1", "2026-11"),
  sent("a5", "e1", "2026-11"),
  sent("a6", "e3", "2026-11"),
];

const input: MatrixInput = {
  year: 2026,
  scopePeriod: "2026-11",
  today: TODAY,
  timezone: TZ,
  clients: [client],
  entities: [music, touring, trust],
  accounts: [checking, card, tour, closed, personal, trustAccount],
  accountPeriods,
};

const model = buildMatrix(input);
const [row] = model.clients;
const month = (period: string) => Number(period.slice(5, 7)) - 1;
const entityRow = (id: string) => row.entities.find((e) => e.id === id)!;
const accountRow = (entityId: string, id: string) => entityRow(entityId).accounts.find((a) => a.id === id)!;

describe("trackedFrom", () => {
  it("uses the earliest account period, or the month the account was added", () => {
    const first = trackedFrom([checking, { id: "new", created_at: "2026-12-02T09:00:00.000Z" }], accountPeriods);
    expect(first.get("a1")).toBe("2026-09");
    expect(first.get("new")).toBe("2026-12");
  });
});

describe("buildMatrix", () => {
  it("lays out twelve months and marks the one in scope", () => {
    expect(model.months.map((m) => m.short)).toEqual(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]);
    expect(model.months.filter((m) => m.inScope).map((m) => m.period)).toEqual(["2026-11"]);
  });

  it("takes each cell straight from account_periods", () => {
    const cells = accountRow("e1", "a1").cells;
    expect(cells[month("2026-10")].status).toBe("package_sent");
    expect(cells[month("2026-11")].status).toBe("tied_out");
    expect(cells[month("2026-11")].label).toBe("Tied Out / Holds Pending");
  });

  it("leaves months before the first one on record blank", () => {
    const cell = accountRow("e1", "a1").cells[month("2026-08")];
    expect(cell.status).toBeNull();
    expect(cell.blank).toBe("untracked");
    expect(cell.href).toBeNull();
  });

  it("leaves a month blank until its statement has closed", () => {
    // Checking closes Dec 31 and the card Dec 25, both after today (Dec 21).
    expect(accountRow("e1", "a1").cells[month("2026-12")].blank).toBe("future");
    expect(accountRow("e1", "a2").cells[month("2026-12")].blank).toBe("future");
    const later = buildMatrix({ ...input, today: "2026-12-27" });
    const cardDec = later.clients[0].entities[0].accounts.find((a) => a.id === "a2")!.cells[month("2026-12")];
    expect(cardDec.status).toBe("not_started");
    expect(cardDec.blank).toBeNull();
  });

  it("sends a click to the tie-out when a statement is in, and to the vault when not", () => {
    expect(accountRow("e1", "a1").cells[month("2026-11")].href).toBe("/tieout/ap-a1-2026-11");
    expect(accountRow("e2", "a3").cells[month("2026-11")].href).toBe("/vault?period=2026-11");
  });

  it("puts the unexplained amount and the deadline in the tooltip facts", () => {
    const cell = accountRow("e1", "a1").cells[month("2026-11")];
    expect(cell.flag).toBe("variance");
    expect(cell.facts).toContain("Unexplained $42.10.");
    expect(cell.facts).toContain("Reconciliation was due Dec 10, 2026, 11 days overdue.");
    const missing = accountRow("e2", "a3").cells[month("2026-11")];
    expect(missing.flag).toBe("overdue");
    expect(missing.facts[0]).toBe("No statement uploaded yet.");
  });

  it("rolls an entity up to its least advanced account, and a client to its least advanced entity", () => {
    expect(entityRow("e1").cells[month("2026-11")].status).toBe("tied_out");
    expect(entityRow("e2").cells[month("2026-11")].status).toBe("not_started");
    expect(row.cells[month("2026-11")].status).toBe("not_started");
    expect(row.cells[month("2026-10")].status).toBe("package_sent");
    // Only checking has a status in September, so the rollup reflects that one account.
    expect(entityRow("e1").cells[month("2026-09")].status).toBe("package_sent");
    expect(entityRow("e2").cells[month("2026-09")].status).toBeNull();
  });

  it("lists excluded and inactive rows without counting them anywhere", () => {
    expect(entityRow("e1").accounts.map((a) => a.id)).toEqual(["a1", "a2"]);
    expect(row.entities.map((e) => e.id)).toEqual(["e1", "e2"]);
    expect(row.excluded.map((x) => [x.name, x.tag, x.reason])).toEqual([
      ["Test Music Old Savings", "Inactive", "Closed account. Not part of the close."],
      ["Test Music Personal Card", "Excluded", "Personal spending, not the LLC."],
      ["Blocked Trust", "Excluded", "Held by the trustee."],
      ["Trust Checking", "Excluded", "Belongs to Blocked Trust, which is excluded."],
    ]);
    // Three included accounts in November: one reconciled (the card).
    expect(model.months[month("2026-11")]).toMatchObject({ total: 3, reconciled: 1 });
    expect(model.months[month("2026-10")]).toMatchObject({ total: 3, reconciled: 3 });
    expect(model.months[month("2026-09")]).toMatchObject({ total: 1, reconciled: 1 });
    expect(model.months[month("2026-12")]).toMatchObject({ total: 0, reconciled: 0 });
  });

  it("counts the month in scope by status for the at a glance panel", () => {
    expect(model.glance.period).toBe("2026-11");
    expect(model.glance.total).toBe(3);
    expect(model.glance.counts).toMatchObject({ not_started: 1, tied_out: 1, reconciled: 1, package_sent: 0 });
    const december = buildMatrix({ ...input, scopePeriod: "2026-12" });
    expect(december.glance.total).toBe(0);
    expect(december.glance.notYetClosed).toBe(3);
  });

  it("keeps the glance on the scope month when another year is on screen", () => {
    const lastYear = buildMatrix({ ...input, year: 2025 });
    expect(lastYear.months.every((m) => !m.inScope && m.total === 0)).toBe(true);
    expect(lastYear.glance.total).toBe(3);
  });

  it("shows only last-4 masks", () => {
    expect(accountRow("e1", "a1").mask).toBe("...4471");
    expect(row.excluded.every((x) => x.mask === null || /^\.\.\.\d{4}$/.test(x.mask))).toBe(true);
  });
});
