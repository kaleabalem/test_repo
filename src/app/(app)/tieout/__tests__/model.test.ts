import { describe, expect, it } from "vitest";

import { MemoryStore } from "@/lib/db/memory-store";
import type { Waterfall, WaterfallSection } from "@/lib/engine/tieout";
import { buildDemoDataset } from "@/lib/seed/demo";

import { buildGrid, buildInvestigationRows, loadTieoutData } from "../data";
import { matchLabel, proofCounts, proofSentence, proofState, rowMatchesFilter, runSentence, type GridFilter } from "../model";

const item = (n: number) => ({ ref: `Statement line ${n}`, date: "2026-11-25", description: "x", amount_cents: 100, statement_line_id: `l${n}`, qbo_transaction_id: null });
const section = (key: WaterfallSection["key"], count: number, effect: "subtract" | "add" = "subtract"): WaterfallSection => ({
  key,
  title: key,
  hint: "",
  effect,
  items: Array.from({ length: count }, (_, i) => item(i + 1)),
  total_cents: count * 100,
});

function waterfall(parts: { after?: number; before?: number; qboOnly?: number; mismatch?: number }, figures: Partial<Waterfall> = {}): Waterfall {
  return {
    statement_ending_cents: 1_000_00,
    qbo_balance_cents: 900_00,
    difference_cents: 100_00,
    sections: [
      section("missing_after_cutoff", parts.after ?? 0),
      section("missing_before_cutoff", parts.before ?? 0),
      section("qbo_only", parts.qboOnly ?? 0, "add"),
      section("amount_mismatch", parts.mismatch ?? 0),
    ],
    explained_cents: 100_00,
    expected_qbo_cents: 900_00,
    unexplained_cents: 0,
    statement_foot_variance_cents: 0,
    tied: true,
    ...figures,
  };
}

describe("proofSentence", () => {
  it("reads the way the brief asks when everything is explained", () => {
    expect(proofSentence(waterfall({ after: 17, qboOnly: 1 }), true)).toBe(
      "17 statement lines are not in QBO yet and 1 QBO row is not on the statement. Together they explain the whole difference.",
    );
  });

  it("states the exact unexplained amount and never rounds it", () => {
    const w = waterfall({ after: 6 }, { difference_cents: 291910, explained_cents: 266910, unexplained_cents: 25000, tied: false });
    expect(proofSentence(w, true)).toBe(
      "6 statement lines are not in QBO yet. Together they explain $2,669.10 of the $2,919.10 difference. $250.00 is still unexplained.",
    );
    const cent = waterfall({ after: 1 }, { difference_cents: 101, explained_cents: 100, unexplained_cents: 1, tied: false });
    expect(proofSentence(cent, true)).toBe("1 statement line is not in QBO yet. It explains $1.00 of the $1.01 difference. $0.01 is still unexplained.");
  });

  it("separates lines waiting in For Review from genuinely missing ones", () => {
    expect(proofSentence(waterfall({ after: 17, before: 2, qboOnly: 2, mismatch: 1 }), true)).toBe(
      "19 statement lines are not in QBO (17 waiting in For Review, 2 genuinely missing), 2 QBO rows are not on the statement and 1 paired line has a different amount in QBO. Together they explain the whole difference.",
    );
  });

  it("says so when nothing is cited and the balances still differ", () => {
    const w = waterfall({}, { explained_cents: 0, unexplained_cents: 100_00, tied: false });
    expect(proofSentence(w, true)).toBe("Every statement line is matched to a QBO row, yet the balances differ by $100.00. No cited item explains it.");
  });

  it("does not claim a proof before the tie-out has run or while a balance is missing", () => {
    expect(proofSentence(waterfall({}, { explained_cents: 0, unexplained_cents: 100_00 }), false)).toMatch(/has not been run yet, so none of the \$100\.00 difference is explained/);
    expect(proofSentence(waterfall({}, { qbo_balance_cents: null, difference_cents: null, unexplained_cents: null }), false)).toMatch(/no QBO balance/);
    expect(proofSentence(waterfall({}, { statement_ending_cents: null, difference_cents: null, unexplained_cents: null }), false)).toMatch(/statement for this month has not been uploaded/);
  });
});

describe("proofState", () => {
  it("is tied only when the tie-out has run and unexplained is exactly zero", () => {
    expect(proofState(waterfall({ after: 2 }), true)).toBe("tied");
    expect(proofState(waterfall({}, { difference_cents: 0, explained_cents: 0 }), false)).toBe("not_run");
    expect(proofState(waterfall({ after: 2 }, { unexplained_cents: 1 }), true)).toBe("open");
    expect(proofState(waterfall({ after: 2 }, { unexplained_cents: -1 }), true)).toBe("open");
    expect(proofState(waterfall({}, { unexplained_cents: 500 }), false)).toBe("open");
    expect(proofState(waterfall({}, { qbo_balance_cents: null, difference_cents: null, unexplained_cents: null }), true)).toBe("missing");
  });

  it("counts every cited item", () => {
    expect(proofCounts(waterfall({ after: 17, before: 2, qboOnly: 2, mismatch: 1 }))).toEqual({ missing_after: 17, missing_before: 2, qbo_only: 2, mismatch: 1, cited: 22 });
  });
});

describe("runSentence and matchLabel", () => {
  it("reports the counts and the exact unexplained amount", () => {
    expect(runSentence({ matched: 13, amount_mismatch: 1, missing: 19, qbo_only: 2, unexplained_cents: 0, new_holds: 3 })).toBe(
      "13 matched, 1 amount mismatch, 19 missing from QBO, 2 in QBO only. Unexplained $0.00. 3 new holds.",
    );
    expect(runSentence({ matched: 9, amount_mismatch: 0, missing: 6, qbo_only: 0, unexplained_cents: 25000, new_holds: 0 })).toBe(
      "9 matched, 6 missing from QBO, 0 in QBO only. Unexplained $250.00.",
    );
  });

  it("names the match type, the days apart and the variance", () => {
    const base = { txn: null, days_apart: null, variance_cents: 0, match_type: "exact" as const };
    expect(matchLabel({ ...base, kind: "matched" })).toMatchObject({ label: "Exact", detail: null, tone: "ok" });
    expect(matchLabel({ ...base, kind: "matched", match_type: "date_window", days_apart: -4 })).toMatchObject({ label: "Date window", detail: "4 days apart" });
    expect(matchLabel({ ...base, kind: "mismatch", variance_cents: -9000 })).toMatchObject({ label: "Amount mismatch", detail: "Variance ($90.00)", tone: "bad" });
    expect(matchLabel({ ...base, kind: "missing_before" })).toMatchObject({ label: "Missing from QBO", tone: "bad" });
    expect(matchLabel({ ...base, kind: "missing_after" })).toMatchObject({ label: "Missing from QBO", tone: "warn" });
  });
});

describe("the grid built from the seeded demo data", () => {
  const P = "2026-11";
  async function load(entityName: string, accountName: string) {
    const store = new MemoryStore(buildDemoDataset("2026-12-21"));
    const entity = (await store.list("entities")).find((e) => e.name === entityName)!;
    const account = (await store.list("accounts", { where: { entity_id: entity.id } })).find((a) => a.name === accountName)!;
    const ap = (await store.find("account_periods", { account_id: account.id, period: P }))!;
    const data = (await loadTieoutData(store, ap.id))!;
    const holds = await store.list("hold_items", { where: { account_id: account.id, period: P } });
    return { store, data, holds, grid: buildGrid(data, holds) };
  }
  const count = (rows: ReturnType<typeof buildGrid>["rows"], f: GridFilter) => rows.filter((r) => rowMatchesFilter(r, f)).length;

  it("aligns Vance Music Operating Checking row by row and ties to the cent", async () => {
    const { data, grid } = await load("Vance Music LLC", "Operating Checking");
    expect(data.waterfall.unexplained_cents).toBe(0);
    expect(grid.stale).toEqual([]);
    expect(count(grid.rows, "matched")).toBe(14);
    expect(count(grid.rows, "mismatch")).toBe(1);
    expect(count(grid.rows, "missing")).toBe(19);
    expect(grid.rows.filter((r) => r.kind === "missing_after")).toHaveLength(17);
    expect(grid.rows.filter((r) => r.kind === "missing_before")).toHaveLength(2);
    expect(count(grid.rows, "qbo_only")).toBe(2);
    expect(count(grid.rows, "cited")).toBe(22);
    // Every statement line appears exactly once, and every line of the month is there.
    const lineNos = grid.rows.filter((r) => r.line).map((r) => r.line!.line_no);
    expect(new Set(lineNos).size).toBe(lineNos.length);
    expect(lineNos).toHaveLength(data.lines.length);
    // The voided QBO row is shown but not counted.
    const voided = grid.rows.filter((r) => r.kind === "not_counted");
    expect(voided).toHaveLength(1);
    expect(voided[0].txn).toMatchObject({ is_voided: true });
    // Every missing line links to its hold.
    for (const r of grid.rows.filter((x) => x.kind === "missing_after" || x.kind === "missing_before")) expect(r.line!.hold).not.toBeNull();
    // The OCR flag carries its note.
    const ocr = grid.rows.filter((r) => r.line?.ocr_flag);
    expect(ocr.length).toBeGreaterThan(0);
    for (const r of ocr) expect(r.line!.ocr_note).toBeTruthy();
  });

  it("shows $250.00 unexplained on Vance Touring Main Checking and gives Claude only cited rows", async () => {
    const { data, grid } = await load("Vance Touring LLC", "Main Checking");
    expect(data.waterfall).toMatchObject({ difference_cents: 291910, explained_cents: 266910, unexplained_cents: 25000 });
    expect(grid.stale).toEqual([]);
    const rows = buildInvestigationRows(data);
    expect(rows).toHaveLength(6);
    for (const r of rows) expect(r.ref).toMatch(/^Statement line \d+$/);
  });

  it("flags a stored result that no longer matches what is on file", async () => {
    const { store, data, holds } = await load("Vance Music LLC", "Operating Checking");
    await store.update("account_periods", data.ap.id, { feed_cutoff_date: "2026-11-25" });
    const moved = (await loadTieoutData(store, data.ap.id))!;
    expect(buildGrid(moved, holds).stale.join(" ")).toMatch(/feed cutoff changed/);

    await store.update("account_periods", data.ap.id, { feed_cutoff_date: data.ap.feed_cutoff_date, qbo_balance_cents: data.ap.qbo_balance_cents! - 500 });
    const off = (await loadTieoutData(store, data.ap.id))!;
    expect(off.waterfall.unexplained_cents).toBe(500);
    expect(buildGrid(off, holds).stale.join(" ")).toMatch(/balances on file changed/);
  });

  it("lists rows that are on file before the first run, without pairing them", async () => {
    const { grid, data } = await load("Reyes Sound LLC", "Operating Checking");
    expect(data.ap.tieout_run_at).toBeNull();
    expect(grid.stale).toEqual([]);
    expect(grid.rows.length).toBeGreaterThan(0);
    expect(grid.rows.every((r) => r.kind === "unpaired" || r.kind === "not_counted")).toBe(true);
  });
});
