import type { ID, LlmUsage, Period } from "@/lib/db/types";
import { addMonths } from "@/lib/format";

/**
 * Claude usage rollups for the Settings page: tokens and cost by client and
 * close month, and by task. Pure functions over `llm_usage` rows. Cost stays
 * in micros (millionths of a dollar) until it is formatted, so nothing is
 * rounded before it is summed.
 */

export interface UsageTotals {
  calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_micros: number;
}

export interface ClientMonthUsage extends UsageTotals {
  period: Period;
  /** Null for calls that were not made for a client. */
  client_id: ID | null;
  client_name: string;
}

export interface MonthUsage extends UsageTotals {
  period: Period;
  clients: ClientMonthUsage[];
}

export interface TaskUsage extends UsageTotals {
  task: LlmUsage["task"];
  models: string[];
}

export interface UsageSummary {
  /** Newest month first. */
  months: MonthUsage[];
  /** Most expensive task first. */
  tasks: TaskUsage[];
  total: UsageTotals;
}

export const TASK_LABEL: Record<LlmUsage["task"], string> = {
  extract: "Document extraction",
  categorize: "Categorization",
  tieout_explain: "Tie-out explanation",
  question: "Client questions",
  commentary: "Package commentary",
  system_check: "System check",
};

export const NO_CLIENT = "Practice, no client";

function zero(): UsageTotals {
  return { calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_micros: 0 };
}

function add(into: UsageTotals, row: LlmUsage): void {
  into.calls += 1;
  into.input_tokens += row.input_tokens;
  into.output_tokens += row.output_tokens;
  into.cache_read_tokens += row.cache_read_tokens;
  into.cache_write_tokens += row.cache_write_tokens;
  into.cost_micros += row.cost_micros;
}

/** The close month a call was for. Calls with no month count toward the month they were made in. */
export function usagePeriod(row: Pick<LlmUsage, "period" | "created_at">): Period {
  return row.period ?? row.created_at.slice(0, 7);
}

export function summarizeUsage(
  rows: LlmUsage[],
  lookup: {
    clientName: (clientId: ID) => string | undefined;
    /** The client an entity belongs to, for rows logged with an entity but no client. */
    clientOfEntity: (entityId: ID) => ID | undefined;
  },
): UsageSummary {
  const total = zero();
  const months = new Map<Period, MonthUsage>();
  const tasks = new Map<LlmUsage["task"], TaskUsage>();

  for (const row of rows) {
    add(total, row);

    const period = usagePeriod(row);
    let month = months.get(period);
    if (!month) {
      month = { period, clients: [], ...zero() };
      months.set(period, month);
    }
    add(month, row);

    const clientId = row.client_id ?? (row.entity_id ? (lookup.clientOfEntity(row.entity_id) ?? null) : null);
    let client = month.clients.find((c) => c.client_id === clientId);
    if (!client) {
      client = {
        period,
        client_id: clientId,
        client_name: clientId ? (lookup.clientName(clientId) ?? "Unknown client") : NO_CLIENT,
        ...zero(),
      };
      month.clients.push(client);
    }
    add(client, row);

    let task = tasks.get(row.task);
    if (!task) {
      task = { task: row.task, models: [], ...zero() };
      tasks.set(row.task, task);
    }
    add(task, row);
    if (!task.models.includes(row.model)) task.models.push(row.model);
  }

  const sortedMonths = [...months.values()].sort((a, b) => b.period.localeCompare(a.period));
  for (const m of sortedMonths) {
    // Clients by name, with calls that belong to no client last.
    m.clients.sort((a, b) => Number(a.client_id === null) - Number(b.client_id === null) || a.client_name.localeCompare(b.client_name));
  }
  const sortedTasks = [...tasks.values()].sort((a, b) => b.cost_micros - a.cost_micros || a.task.localeCompare(b.task));
  for (const t of sortedTasks) t.models.sort();

  return { months: sortedMonths, tasks: sortedTasks, total };
}

export interface MonthCostPoint {
  period: Period;
  cost_micros: number;
  calls: number;
}

/**
 * Cost per month for the chart: a fixed run of consecutive months ending at
 * `through`, oldest first. Months with no calls are present at zero, so a gap
 * reads as a gap.
 */
export function monthlyCostSeries(months: MonthUsage[], through: Period, count = 6): MonthCostPoint[] {
  const byPeriod = new Map(months.map((m) => [m.period, m]));
  return Array.from({ length: count }, (_, i) => {
    const period = addMonths(through, i - (count - 1));
    const m = byPeriod.get(period);
    return { period, cost_micros: m?.cost_micros ?? 0, calls: m?.calls ?? 0 };
  });
}
