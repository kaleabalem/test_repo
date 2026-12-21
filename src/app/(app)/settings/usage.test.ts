import { describe, expect, it } from "vitest";

import type { LlmUsage } from "@/lib/db/types";

import { monthlyCostSeries, NO_CLIENT, summarizeUsage, usagePeriod } from "./usage";

let n = 0;
function row(over: Partial<LlmUsage>): LlmUsage {
  n += 1;
  return {
    id: `u${n}`,
    client_id: null,
    entity_id: null,
    period: "2026-11",
    task: "extract",
    model: "model-a",
    input_tokens: 1000,
    output_tokens: 100,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost_micros: 10_000,
    job_id: null,
    created_at: "2026-12-02T15:00:00.000Z",
    ...over,
  };
}

const names = new Map([
  ["c1", "Marlowe Vance"],
  ["c2", "Larkspur Design Co."],
]);
const lookup = {
  clientName: (id: string) => names.get(id),
  clientOfEntity: (id: string) => (id === "e1" ? "c1" : undefined),
};

describe("summarizeUsage", () => {
  const rows = [
    row({ client_id: "c1", cost_micros: 300_000, input_tokens: 5000, cache_read_tokens: 2000 }),
    row({ client_id: "c2", cost_micros: 50_000, task: "categorize", model: "model-b" }),
    row({ entity_id: "e1", cost_micros: 25_000, task: "categorize", model: "model-a" }),
    row({ cost_micros: 5_000, task: "commentary" }),
    row({ client_id: "c1", period: "2026-10", cost_micros: 120_000 }),
    row({ client_id: "c2", period: null, created_at: "2026-09-14T10:00:00.000Z", cost_micros: 1_500 }),
  ];
  const summary = summarizeUsage(rows, lookup);

  it("totals every call without rounding", () => {
    expect(summary.total.calls).toBe(6);
    expect(summary.total.cost_micros).toBe(501_500);
    expect(summary.total.input_tokens).toBe(10_000);
    expect(summary.total.cache_read_tokens).toBe(2000);
  });

  it("groups by close month, newest first, and the months add up to the total", () => {
    expect(summary.months.map((m) => m.period)).toEqual(["2026-11", "2026-10", "2026-09"]);
    expect(summary.months.reduce((s, m) => s + m.cost_micros, 0)).toBe(summary.total.cost_micros);
    for (const m of summary.months) {
      expect(m.clients.reduce((s, c) => s + c.cost_micros, 0)).toBe(m.cost_micros);
      expect(m.clients.reduce((s, c) => s + c.calls, 0)).toBe(m.calls);
    }
  });

  it("keeps each client separate and puts calls with no client last", () => {
    const nov = summary.months[0];
    expect(nov.clients.map((c) => c.client_name)).toEqual(["Larkspur Design Co.", "Marlowe Vance", NO_CLIENT]);
    // A row logged with only an entity counts toward that entity's client.
    expect(nov.clients.find((c) => c.client_id === "c1")?.cost_micros).toBe(325_000);
    expect(nov.clients.find((c) => c.client_id === "c2")?.cost_micros).toBe(50_000);
    expect(nov.clients.find((c) => c.client_id === null)?.cost_micros).toBe(5_000);
  });

  it("ranks tasks by cost and lists the models each used", () => {
    expect(summary.tasks.map((t) => t.task)).toEqual(["extract", "categorize", "commentary"]);
    expect(summary.tasks[0].cost_micros).toBe(421_500);
    expect(summary.tasks[1].models).toEqual(["model-a", "model-b"]);
    expect(summary.tasks.reduce((s, t) => s + t.cost_micros, 0)).toBe(summary.total.cost_micros);
  });

  it("uses the month a call was made when it has no close month", () => {
    expect(usagePeriod({ period: null, created_at: "2026-09-14T10:00:00.000Z" })).toBe("2026-09");
    expect(usagePeriod({ period: "2026-11", created_at: "2026-12-02T15:00:00.000Z" })).toBe("2026-11");
  });

  it("returns an empty summary for no calls", () => {
    const empty = summarizeUsage([], lookup);
    expect(empty.months).toEqual([]);
    expect(empty.tasks).toEqual([]);
    expect(empty.total.cost_micros).toBe(0);
  });
});

describe("monthlyCostSeries", () => {
  it("gives consecutive months ending at the month in scope, with empty months at zero", () => {
    const summary = summarizeUsage(
      [row({ period: "2026-11", cost_micros: 960_000 }), row({ period: "2026-09", cost_micros: 40_000 })],
      lookup,
    );
    const series = monthlyCostSeries(summary.months, "2026-11", 4);
    expect(series.map((p) => p.period)).toEqual(["2026-08", "2026-09", "2026-10", "2026-11"]);
    expect(series.map((p) => p.cost_micros)).toEqual([0, 40_000, 0, 960_000]);
    expect(series.map((p) => p.calls)).toEqual([0, 1, 0, 1]);
  });

  it("crosses a year boundary", () => {
    const series = monthlyCostSeries([], "2027-02", 4);
    expect(series.map((p) => p.period)).toEqual(["2026-11", "2026-12", "2027-01", "2027-02"]);
  });
});
