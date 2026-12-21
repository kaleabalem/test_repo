import { describe, expect, it } from "vitest";

import { withDefaults } from "@/lib/db/defaults";
import type { Account, AccountPeriod, CalendarEvent, Client, ClosePeriod, Entity } from "@/lib/db/types";
import { hasEmDash } from "@/lib/format";

import {
  buildEntries,
  cleanMilestone,
  dayLabel,
  entryState,
  eventsInScope,
  expandMilestones,
  isValidDate,
  monthWeeks,
  type MilestoneInput,
} from "./model";

const TODAY = "2026-12-21"; // a Monday

const event = (over: Partial<CalendarEvent> & Pick<CalendarEvent, "id" | "title" | "event_date">): CalendarEvent =>
  withDefaults("calendar_events", over);

const dates = (events: CalendarEvent[], from: string, to: string) => expandMilestones(events, from, to).map((o) => o.date);

describe("cleanMilestone", () => {
  const raw: MilestoneInput = {
    title: "  Q4 estimated   tax payments due ",
    event_date: "2027-01-15",
    kind: "tax",
    recurrence: "annual",
    client_id: "",
    entity_id: null,
    notes: "  ",
  };

  it("tidies the title and turns blanks into nulls", () => {
    expect(cleanMilestone(raw)).toEqual({
      title: "Q4 estimated tax payments due",
      event_date: "2027-01-15",
      kind: "tax",
      recurrence: "annual",
      client_id: null,
      entity_id: null,
      notes: null,
    });
  });

  it("keeps stored text free of long dashes", () => {
    const cleaned = cleanMilestone({ ...raw, title: "Form 1099 \u2014 file with the state", notes: "Jan 15 \u2013 Jan 31 window" });
    expect(hasEmDash(cleaned.title)).toBe(false);
    expect(hasEmDash(cleaned.notes ?? "")).toBe(false);
    expect(cleaned.title).toBe("Form 1099, file with the state");
  });

  it("rejects a missing title, a bad date and unknown choices", () => {
    expect(() => cleanMilestone({ ...raw, title: "   " })).toThrow("Give the milestone a title.");
    expect(() => cleanMilestone({ ...raw, title: "x".repeat(141) })).toThrow("under 140");
    expect(() => cleanMilestone({ ...raw, event_date: "2027-02-30" })).toThrow("Pick a valid date.");
    expect(() => cleanMilestone({ ...raw, kind: "statement_close" as MilestoneInput["kind"] })).toThrow("Pick a kind");
    expect(() => cleanMilestone({ ...raw, recurrence: "weekly" as MilestoneInput["recurrence"] })).toThrow("Pick how often");
    expect(() => cleanMilestone({ ...raw, notes: "n".repeat(1001) })).toThrow("under 1,000");
  });

  it("knows a real date from a made-up one", () => {
    expect(isValidDate("2028-02-29")).toBe(true);
    expect(isValidDate("2027-02-29")).toBe(false);
    expect(isValidDate("12/21/2026")).toBe(false);
  });
});

describe("expandMilestones", () => {
  it("lists a one-off milestone only inside the range", () => {
    const ev = event({ id: "m1", title: "Planning call", event_date: "2026-12-27" });
    expect(dates([ev], "2026-12-01", "2026-12-31")).toEqual(["2026-12-27"]);
    expect(dates([ev], "2027-01-01", "2027-01-31")).toEqual([]);
  });

  it("repeats monthly and moves a missing day to the end of the month", () => {
    const ev = event({ id: "m2", title: "Sales tax filing", event_date: "2026-10-31", kind: "tax", recurrence: "monthly" });
    expect(dates([ev], "2026-10-01", "2027-03-31")).toEqual(["2026-10-31", "2026-11-30", "2026-12-31", "2027-01-31", "2027-02-28", "2027-03-31"]);
  });

  it("repeats quarterly and yearly from its own date, never before it", () => {
    const quarterly = event({ id: "m3", title: "Estimated payments", event_date: "2026-04-15", kind: "tax", recurrence: "quarterly" });
    expect(dates([quarterly], "2026-01-01", "2027-01-31")).toEqual(["2026-04-15", "2026-07-15", "2026-10-15", "2027-01-15"]);
    const annual = event({ id: "m4", title: "Forms 1099 due", event_date: "2027-01-31", kind: "tax", recurrence: "annual" });
    expect(dates([annual], "2026-01-01", "2029-12-31")).toEqual(["2027-01-31", "2028-01-31", "2029-01-31"]);
  });

  it("lists the same milestone once when two rows land on the same date", () => {
    const y2026 = event({ id: "old", title: "Q4 estimated tax payments due", event_date: "2026-01-15", kind: "tax", recurrence: "annual" });
    const y2027 = event({ id: "new", title: "Q4 estimated tax payments due", event_date: "2027-01-15", kind: "tax", recurrence: "annual" });
    const found = expandMilestones([y2026, y2027], "2027-01-01", "2027-01-31");
    expect(found).toHaveLength(1);
    expect(found[0].event.id).toBe("new");
  });

  it("keeps milestones of different clients apart", () => {
    const a = event({ id: "a", title: "Year-end call", event_date: "2026-12-27", client_id: "c1" });
    const b = event({ id: "b", title: "Year-end call", event_date: "2026-12-27", client_id: "c2" });
    expect(expandMilestones([a, b], "2026-12-01", "2026-12-31")).toHaveLength(2);
  });
});

describe("eventsInScope", () => {
  it("shows practice-wide milestones and those of the clients and entities in scope", () => {
    const events = [
      event({ id: "all", title: "Practice wide", event_date: "2026-12-01" }),
      event({ id: "mine", title: "Client one", event_date: "2026-12-01", client_id: "c1" }),
      event({ id: "other", title: "Client two", event_date: "2026-12-01", client_id: "c2" }),
      event({ id: "ent", title: "Entity of client two", event_date: "2026-12-01", client_id: "c2", entity_id: "e9" }),
    ];
    expect(eventsInScope(events, new Set(["c1"]), new Set(["e1"])).map((e) => e.id)).toEqual(["all", "mine"]);
  });
});

describe("entryState", () => {
  const recon = (date: string, done = false) => entryState({ kind: "recon_due", date, done }, TODAY);

  it("is done whatever the date once the work is finished", () => {
    expect(recon("2026-12-10", true)).toBe("done");
    expect(recon("2026-12-30", true)).toBe("done");
  });

  it("is overdue after the date, soon within three days, scheduled further out", () => {
    expect(recon("2026-12-20")).toBe("overdue");
    expect(recon("2026-12-21")).toBe("soon");
    expect(recon("2026-12-24")).toBe("soon");
    expect(recon("2026-12-25")).toBe("scheduled");
  });

  it("gives a statement three days to arrive before calling it missing", () => {
    const close = (date: string) => entryState({ kind: "statement_close", date, done: false }, TODAY);
    expect(close("2026-12-20")).toBe("waiting");
    expect(close("2026-12-19")).toBe("waiting");
    expect(close("2026-12-18")).toBe("overdue");
  });

  it("never colors a tax, reporting or custom milestone by lateness", () => {
    expect(entryState({ kind: "tax", date: "2026-12-01", done: false }, TODAY)).toBe("milestone");
    expect(entryState({ kind: "custom", date: "2026-12-22", done: false }, TODAY)).toBe("milestone");
  });
});

describe("buildEntries", () => {
  const client: Client = withDefaults("clients", { id: "c1", name: "Test Artist", code: "TA" });
  const entity: Entity = withDefaults("entities", { id: "e1", client_id: "c1", name: "Test Music LLC", short_name: "Test Music" });
  const account = (id: string, name: string, mask: string): Account =>
    withDefaults("accounts", {
      id,
      entity_id: "e1",
      name,
      account_mask: mask,
      statement_close_day: 31,
      created_at: "2026-10-03T12:00:00.000Z",
    });
  const checking = account("a1", "Operating Checking", "4471");
  const card = account("a2", "Business Card", "2055");
  const savings = account("a3", "Reserve Savings", "9902");
  const ap = (accountId: string, period: string, over: Partial<AccountPeriod> = {}): AccountPeriod =>
    withDefaults("account_periods", { id: `ap-${accountId}-${period}`, account_id: accountId, entity_id: "e1", period, ...over });

  const accountPeriods = [
    ap("a1", "2026-10", { status: "package_sent", ending_balance_cents: 1, recon_status: "verified" }),
    ap("a1", "2026-11", { status: "tied_out", ending_balance_cents: 250_000, recon_due_on: "2026-12-10" }),
    ap("a2", "2026-11", { status: "approved_for_qbo", ending_balance_cents: -90_000, recon_due_on: "2026-12-10" }),
    ap("a3", "2026-11", { status: "reconciled", ending_balance_cents: 500_000, recon_status: "verified", recon_due_on: "2026-12-10" }),
  ];
  const closePeriods: ClosePeriod[] = [
    withDefaults("close_periods", { id: "cp1", entity_id: "e1", period: "2026-11", status: "tied_out", package_due_on: "2026-12-20" }),
  ];
  const milestone = event({ id: "m1", title: "Year-end planning call", event_date: "2026-12-27", client_id: "c1", notes: "Bring the 1099 list." });

  const entries = buildEntries({
    from: "2026-12-01",
    to: "2026-12-31",
    today: TODAY,
    clients: [client],
    entities: [entity],
    accounts: [checking, card, savings],
    accountPeriods,
    closePeriods,
    events: [milestone],
  });
  const find = (id: string) => entries.find((e) => e.id === id)!;

  it("sends each item to where it gets resolved", () => {
    expect(find("recon:a1:2026-11")).toMatchObject({ href: "/tieout/ap-a1-2026-11", action: "Open tie-out", state: "overdue", stateLabel: "11d late" });
    expect(find("recon:a2:2026-11")).toMatchObject({ href: "/runner", action: "Open runner" });
    expect(find("recon:a3:2026-11")).toMatchObject({ state: "done", stateLabel: "Reconciled" });
    expect(find("pkg:e1:2026-11")).toMatchObject({ href: "/packages", action: "Open packages", state: "overdue", stateLabel: "1d late" });
    expect(find("close:a1:2026-12")).toMatchObject({ href: "/vault?period=2026-12", action: "Upload statement", state: "scheduled", stateLabel: "In 10d" });
  });

  it("carries the close month so a click can put it in scope", () => {
    expect(find("recon:a1:2026-11").period).toBe("2026-11");
    expect(find("close:a1:2026-12").period).toBe("2026-12");
  });

  it("adds milestones with no link of their own", () => {
    const ms = find("ms:m1:2026-12-27");
    expect(ms).toMatchObject({ state: "milestone", href: null, eventId: "m1", clientCode: "TA", stateLabel: "In 6d", notes: "Bring the 1099 list." });
  });

  it("shows only last-4 masks in the short label", () => {
    expect(find("recon:a1:2026-11").short).toBe("Test Music ...4471");
  });

  it("leaves out months before an account was on record", () => {
    // The card and savings have no row before November, so their October dates are not part of any close.
    const november = buildEntries({
      from: "2026-11-01",
      to: "2026-11-30",
      today: TODAY,
      clients: [client],
      entities: [entity],
      accounts: [checking, card, savings],
      accountPeriods,
      closePeriods,
      events: [],
    });
    const ids = november.map((e) => e.id);
    expect(ids).toContain("recon:a1:2026-10");
    expect(ids).not.toContain("recon:a2:2026-10");
    expect(ids).not.toContain("recon:a3:2026-10");
  });

  it("orders each day by what needs attention first", () => {
    const sameDay = entries.filter((e) => e.date === "2026-12-10").map((e) => e.state);
    expect(sameDay).toEqual(["overdue", "overdue", "done"]);
    expect(entries.map((e) => e.date)).toEqual([...entries.map((e) => e.date)].sort());
  });
});

describe("month grid", () => {
  it("pads December 2026 from Sunday Nov 29 to Saturday Jan 2", () => {
    const weeks = monthWeeks("2026-12");
    expect(weeks).toHaveLength(5);
    expect(weeks[0][0]).toBe("2026-11-29");
    expect(weeks[4][6]).toBe("2027-01-02");
    expect(weeks.every((w) => w.length === 7)).toBe(true);
  });

  it("labels a day with its weekday", () => {
    expect(dayLabel(TODAY)).toBe("Mon, Dec 21");
    expect(dayLabel(TODAY, { year: true })).toBe("Mon, Dec 21, 2026");
  });
});
