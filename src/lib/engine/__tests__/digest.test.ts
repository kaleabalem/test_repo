import { describe, expect, it } from "vitest";

import { withDefaults } from "@/lib/db/defaults";
import type { Account, AccountPeriod, Client, ClosePeriod, Entity, OpenQuestion } from "@/lib/db/types";
import { hasEmDash } from "@/lib/format";

import { buildBlockers, type Blocker } from "../close";
import { buildDigest, labelBlockers, shouldSendDigest, type DigestBlocker } from "../digest";

const TODAY = "2026-12-21"; // a Monday
const PERIOD = "2026-11";

const client: Client = withDefaults("clients", { id: "c1", name: "Test Artist", code: "TA" });
const entity: Entity = withDefaults("entities", { id: "e1", client_id: "c1", name: "Test Music LLC", short_name: "Test Music" });
const checking: Account = withDefaults("accounts", { id: "a1", entity_id: "e1", name: "Operating Checking", account_mask: "4471" });
const card: Account = withDefaults("accounts", {
  id: "a2",
  entity_id: "e1",
  name: "Business Card",
  account_mask: "2055",
  account_type: "credit_card",
});
const savings: Account = withDefaults("accounts", {
  id: "a3",
  entity_id: "e1",
  name: "Reserve Savings",
  account_mask: "9902",
  feed_status: "error",
  feed_error_code: "377",
});

const ap = (accountId: string, over: Partial<AccountPeriod> = {}): AccountPeriod =>
  withDefaults("account_periods", {
    id: `ap-${accountId}`,
    account_id: accountId,
    entity_id: "e1",
    period: PERIOD,
    recon_due_on: "2026-12-10",
    ...over,
  });

const closePeriod: ClosePeriod = withDefaults("close_periods", {
  id: "cp1",
  entity_id: "e1",
  period: PERIOD,
  status: "tied_out",
  package_due_on: "2026-12-20",
});

const question = (over: Partial<OpenQuestion> = {}): OpenQuestion =>
  withDefaults("open_questions", {
    id: "q1",
    client_id: "c1",
    entity_id: "e1",
    audience: "client",
    question_no: 4,
    question_text: "What was the $2,400.00 payment to Halden Strings on Nov 13 for?",
    created_by: "Demo CPA",
    status: "open",
    period: PERIOD,
    amount_cents: -240_000,
    first_sent_at: "2026-12-12T16:30:00.000Z",
    last_sent_at: "2026-12-12T16:30:00.000Z",
    times_sent: 1,
    ...over,
  });

function scenario(questions: OpenQuestion[] = [question()]): DigestBlocker[] {
  const blockers = buildBlockers({
    today: TODAY,
    periods: [PERIOD],
    clients: [client],
    entities: [entity],
    accounts: [checking, card, savings],
    accountPeriods: [
      // Statement in, tie-out never run: an overdue reconciliation.
      ap("a1", { ending_balance_cents: 100_000 }),
      // Tie-out run with $250.00 it cannot explain.
      ap("a3", { ending_balance_cents: 500_000, tieout_run_at: "2026-12-04T15:00:00.000Z", unexplained_cents: 25_000 }),
      // The card has no row at all: its statement is missing.
    ],
    closePeriods: [closePeriod],
    holds: [],
    batches: [],
    questions,
    alerts: [],
    unansweredDays: 7,
  });
  return labelBlockers(blockers, { clients: [client], entities: [entity], accounts: [checking, card, savings] });
}

const build = (blockers: DigestBlocker[]) =>
  buildDigest({ blockers, today: TODAY, practiceName: "ZEMA Finance", unansweredDays: 7, appUrl: "https://close.example.com/" });

const sectionOf = (body: string, heading: string): string[] => {
  const lines = body.split("\n");
  const start = lines.findIndex((l) => l.startsWith(heading));
  expect(start).toBeGreaterThanOrEqual(0);
  const out: string[] = [];
  for (let i = start + 1; i < lines.length && lines[i].startsWith("- "); i++) out.push(lines[i]);
  return out;
};

describe("buildDigest", () => {
  it("returns null when there is nothing to report", () => {
    expect(build([])).toBeNull();
  });

  it("groups blockers into the four sections and counts them", () => {
    const digest = build(scenario());
    expect(digest).not.toBeNull();
    expect(digest!.counts).toEqual({ overdue: 2, missing: 1, unanswered: 1, other: 3, total: 7 });
    expect(digest!.subject).toBe("ZEMA Finance close digest: 2 overdue, 1 missing statement, 1 unanswered, 3 other");

    const body = digest!.body;
    expect(body).toContain("ZEMA Finance close digest\nMonday, Dec 21, 2026");
    expect(body).toContain(
      "7 open items: 2 overdue reconciliations, 1 missing statement, 1 unanswered client item, 3 other blockers.",
    );
    expect(body).toContain("OVERDUE RECONCILIATIONS (2)");
    expect(body).toContain("MISSING STATEMENTS (1)");
    expect(body).toContain("UNANSWERED CLIENT ITEMS OLDER THAN 7 DAYS (1)");
    expect(body).toContain("OTHER BLOCKERS (3)");
    expect(body.endsWith("Open the close tracker: https://close.example.com/close")).toBe(true);
  });

  it("names the client code, entity, masked account and how late on each overdue line", () => {
    const lines = sectionOf(build(scenario())!.body, "OVERDUE RECONCILIATIONS");
    expect(lines).toContain(
      "- [TA] Test Music, Operating Checking ...4471: Nov 2026 reconciliation is 11 days overdue (was due Dec 10). Statement is uploaded but the tie-out has not been run.",
    );
    expect(lines.some((l) => l.startsWith("- [TA] Test Music, Reserve Savings ...9902: Nov 2026 reconciliation is 11 days overdue"))).toBe(
      true,
    );
  });

  it("reports a missing statement with how long ago it closed and the reconciliation deadline", () => {
    const lines = sectionOf(build(scenario())!.body, "MISSING STATEMENTS");
    expect(lines).toEqual([
      "- [TA] Test Music, Business Card ...2055: Nov 2026. The statement closed 21 days ago and has not been uploaded. Reconciliation is 11 days overdue (was due Dec 10).",
    ]);
  });

  it("reports unanswered client items with their number, age, amount and question", () => {
    const lines = sectionOf(build(scenario())!.body, "UNANSWERED CLIENT ITEMS");
    expect(lines).toEqual([
      "- [TA] Test Music: Client item #4 unanswered for 9 days. Amount ($2,400.00). What was the $2,400.00 payment to Halden Strings on Nov 13 for?",
    ]);
  });

  it("lists every other blocker once, without repeating the account label", () => {
    const lines = sectionOf(build(scenario())!.body, "OTHER BLOCKERS");
    expect(lines).toHaveLength(3);
    expect(lines).toContain("- [TA] Test Music, Reserve Savings ...9902: Bank feed error 377.");
    expect(lines).toContain(
      "- [TA] Test Music, Reserve Savings ...9902: Unexplained $250.00, Nov 2026. Reconciliation is 11 days overdue (was due Dec 10).",
    );
    expect(lines).toContain('- [TA] Test Music: Nov 2026 package overdue by 1 day. Close is at "Tied Out / Holds Pending".');
  });

  it("shows None under a heading with no items", () => {
    const onlyFeed = scenario().filter((b) => b.kind === "feed_error");
    const digest = build(onlyFeed)!;
    expect(digest.counts).toEqual({ overdue: 0, missing: 0, unanswered: 0, other: 1, total: 1 });
    expect(digest.subject).toBe("ZEMA Finance close digest: 1 other");
    expect(digest.body).toContain("OVERDUE RECONCILIATIONS (0)\n- None");
    expect(digest.body).toContain("MISSING STATEMENTS (0)\n- None");
    expect(digest.body).toContain("1 open item: 0 overdue reconciliations, 0 missing statements, 0 unanswered client items, 1 other blocker.");
  });

  it("leaves out client items that have not been quiet for the full reminder window", () => {
    const blockers = scenario().filter((b) => b.kind === "client_unanswered");
    expect(blockers).toHaveLength(1);
    // Built with a 7 day threshold, reported with a 14 day one: 9 days is not old enough.
    const digest = buildDigest({ blockers, today: TODAY, practiceName: "ZEMA Finance", unansweredDays: 14, appUrl: "https://x.example" });
    expect(digest).toBeNull();
  });

  it("never reports a client question that was never sent or is internal", () => {
    const blockers = scenario([
      question({ id: "q2", last_sent_at: null, first_sent_at: null, times_sent: 0, status: "draft" }),
      question({ id: "q3", audience: "internal", last_sent_at: null, first_sent_at: null, times_sent: 0 }),
    ]);
    expect(build(blockers)!.counts.unanswered).toBe(0);
  });

  it("orders overdue reconciliations with the most overdue first", () => {
    const base = scenario().find((b) => b.kind === "recon_overdue")!;
    const digest = build([
      { ...base, id: "x1", account_name: "Later", days_left: -2, due_on: "2026-12-19" },
      { ...base, id: "x2", account_name: "Earlier", days_left: -30, due_on: "2026-11-21" },
    ])!;
    const lines = sectionOf(digest.body, "OVERDUE RECONCILIATIONS");
    expect(lines[0]).toContain("Earlier");
    expect(lines[0]).toContain("30 days overdue (was due Nov 21)");
    expect(lines[1]).toContain("2 days overdue (was due Dec 19)");
  });

  it("says when something is due today or still upcoming, with the year when it differs", () => {
    const base = scenario().find((b) => b.kind === "unexplained_variance")!;
    const digest = build([
      { ...base, id: "y1", days_left: 0, due_on: TODAY },
      { ...base, id: "y2", days_left: 15, due_on: "2027-01-05" },
    ])!;
    const lines = sectionOf(digest.body, "OTHER BLOCKERS");
    expect(lines[0]).toContain("Reconciliation is due today (Dec 21).");
    expect(lines[1]).toContain("Reconciliation is due in 15 days (Jan 5, 2027).");
  });

  it("falls back to the blocker title when no labels were attached", () => {
    const plain: Blocker[] = buildBlockers({
      today: TODAY,
      periods: [PERIOD],
      clients: [client],
      entities: [entity],
      accounts: [checking],
      accountPeriods: [ap("a1", { ending_balance_cents: 100_000 })],
      closePeriods: [],
      holds: [],
      batches: [],
      questions: [],
      alerts: [],
      unansweredDays: 7,
    });
    const lines = sectionOf(build(plain)!.body, "OVERDUE RECONCILIATIONS");
    expect(lines).toEqual([
      "- Reconciliation overdue by 11 days: Test Music Operating Checking ...4471, Nov 2026. Statement is uploaded but the tie-out has not been run.",
    ]);
  });

  it("contains no em dashes or en dashes and masks long identifiers, whatever the source text says", () => {
    const base = scenario().find((b) => b.kind === "client_unanswered")!;
    const digest = build([
      { ...base, detail: "Wire to account 000123456789 \u2014 what was it for? Dates Nov 3\u20135." },
      ...scenario().filter((b) => b.kind !== "client_unanswered"),
    ])!;
    expect(hasEmDash(digest.subject)).toBe(false);
    expect(hasEmDash(digest.body)).toBe(false);
    expect(digest.body).not.toContain("000123456789");
    expect(digest.body).toContain("...6789");
  });

  it("uses a neutral name when the practice name is blank", () => {
    const digest = buildDigest({ blockers: scenario(), today: TODAY, practiceName: "  ", unansweredDays: 7, appUrl: "https://x.example" })!;
    expect(digest.subject.startsWith("Practice close digest: ")).toBe(true);
  });
});

describe("labelBlockers", () => {
  it("attaches the client code, entity short name and last four of the account", () => {
    const labelled = scenario();
    const feed = labelled.find((b) => b.kind === "feed_error")!;
    expect(feed).toMatchObject({ client_code: "TA", entity_short_name: "Test Music", account_name: "Reserve Savings", account_mask: "9902" });
    const pkg = labelled.find((b) => b.kind === "package_due")!;
    expect(pkg).toMatchObject({ client_code: "TA", entity_short_name: "Test Music", account_name: null, account_mask: null });
  });

  it("leaves labels empty for ids it does not know", () => {
    const [b] = labelBlockers([{ ...scenario()[0], client_id: "nope", entity_id: "nope", account_id: "nope" }], {
      clients: [],
      entities: [],
      accounts: [],
    });
    expect(b).toMatchObject({ client_code: null, entity_short_name: null, account_name: null, account_mask: null });
  });
});

describe("shouldSendDigest", () => {
  const week = ["2026-12-20", "2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26"]; // Sun to Sat

  it("never sends when the digest is off", () => {
    expect(week.some((d) => shouldSendDigest("off", d))).toBe(false);
  });

  it("sends every day when daily", () => {
    expect(week.every((d) => shouldSendDigest("daily", d))).toBe(true);
  });

  it("sends only on Mondays when weekly", () => {
    expect(week.filter((d) => shouldSendDigest("weekly", d))).toEqual(["2026-12-21"]);
    expect(shouldSendDigest("weekly", "2027-01-04")).toBe(true);
    expect(shouldSendDigest("weekly", "2024-02-29")).toBe(false); // a Thursday in a leap year
  });
});
