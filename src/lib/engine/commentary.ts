/**
 * Executive commentary for the monthly package: the figures Claude is allowed to
 * cite, the check that every number in a bullet is one of them, and a rules-based
 * commentary used when Claude is unavailable or fails that check.
 */

import type { Period } from "@/lib/db/types";
import { formatUsd, noEmDash, periodLabel, plural, toCents } from "@/lib/format";

export interface CommentaryInput {
  entityName: string;
  period: Period;
  income_cents: number;
  prior_income_cents: number | null;
  /** Cost of goods sold plus expenses. */
  expenses_cents: number;
  prior_expenses_cents: number | null;
  net_income_cents: number;
  prior_net_income_cents: number | null;
  ytd_income_cents: number | null;
  ytd_net_income_cents: number | null;
  /** Total of bank accounts on the balance sheet. */
  cash_cents: number | null;
  prior_cash_cents: number | null;
  /** Largest expense accounts this month, largest first. */
  top_expenses: { name: string; cents: number; prior_cents: number | null }[];
  /** Largest income accounts this month, largest first. */
  top_income: { name: string; cents: number }[];
  open_client_questions: number;
  /** Accounts in this entity not yet reconciled to $0.00 for the period. */
  unreconciled_accounts: number;
  /** Total dollars sitting in Unclassified / Hold. */
  unclassified_cents: number;
  /** Plain statements of fact from the app (alerts, recoverable withholding, advances). */
  notes: string[];
}

export interface Figure {
  label: string;
  cents: number;
}

/** Every dollar figure commentary may cite. Anything else in a bullet fails verification. */
export function figuresOf(input: CommentaryInput): Figure[] {
  const out: Figure[] = [];
  const add = (label: string, cents: number | null | undefined) => {
    if (cents !== null && cents !== undefined) out.push({ label, cents });
  };
  const month = periodLabel(input.period, { long: true });
  add(`Income, ${month}`, input.income_cents);
  add("Income, prior month", input.prior_income_cents);
  if (input.prior_income_cents !== null) add("Change in income vs prior month", input.income_cents - input.prior_income_cents);
  add(`Total costs and expenses, ${month}`, input.expenses_cents);
  add("Total costs and expenses, prior month", input.prior_expenses_cents);
  if (input.prior_expenses_cents !== null)
    add("Change in costs and expenses vs prior month", input.expenses_cents - input.prior_expenses_cents);
  add(`Net income, ${month}`, input.net_income_cents);
  add("Net income, prior month", input.prior_net_income_cents);
  if (input.prior_net_income_cents !== null)
    add("Change in net income vs prior month", input.net_income_cents - input.prior_net_income_cents);
  add("Income, year to date", input.ytd_income_cents);
  add("Net income, year to date", input.ytd_net_income_cents);
  add("Cash in bank at month end", input.cash_cents);
  add("Cash in bank, prior month end", input.prior_cash_cents);
  if (input.cash_cents !== null && input.prior_cash_cents !== null)
    add("Change in cash vs prior month end", input.cash_cents - input.prior_cash_cents);
  for (const e of input.top_expenses) {
    add(`Expense: ${e.name}`, e.cents);
    if (e.prior_cents !== null) {
      add(`Expense: ${e.name}, prior month`, e.prior_cents);
      add(`Expense: ${e.name}, change vs prior month`, e.cents - e.prior_cents);
    }
  }
  for (const i of input.top_income) add(`Income: ${i.name}`, i.cents);
  add("Unclassified / Hold", input.unclassified_cents);
  return out;
}

const MONEY = /\(?-?\$\s?\d[\d,]*(?:\.\d{1,2})?\)?/g;
const PERCENT = /\d+(?:\.\d+)?\s?%/g;

export interface BulletCheck {
  bullet: string;
  ok: boolean;
  /** Amounts that are not one of the supplied figures. */
  unverified: string[];
}

/**
 * A bullet passes only if every dollar amount in it equals a supplied figure
 * (to the cent, or to the whole dollar) and it contains no percentages, which
 * the app does not supply and Claude must not compute.
 */
export function checkBullet(bullet: string, figures: Figure[]): BulletCheck {
  const allowed = new Set<number>();
  for (const f of figures) {
    const abs = Math.abs(f.cents);
    allowed.add(abs);
    allowed.add(Math.round(abs / 100) * 100);
  }
  const unverified: string[] = [];
  for (const token of bullet.match(MONEY) ?? []) {
    const cents = toCents(token);
    if (cents === null || !allowed.has(Math.abs(cents))) unverified.push(token);
  }
  for (const token of bullet.match(PERCENT) ?? []) unverified.push(token);
  return { bullet, ok: unverified.length === 0, unverified };
}

const direction = (delta: number, up = "up", down = "down") => (delta >= 0 ? up : down);

/** Deterministic commentary. Every number is a supplied figure, so it always verifies. */
export function rulesCommentary(input: CommentaryInput): string[] {
  const month = periodLabel(input.period, { long: true });
  const bullets: string[] = [];

  let income = `Income for ${month} was ${formatUsd(input.income_cents)}`;
  if (input.prior_income_cents !== null) {
    const delta = input.income_cents - input.prior_income_cents;
    income += `, ${direction(delta)} ${formatUsd(Math.abs(delta))} from ${formatUsd(input.prior_income_cents)} the month before`;
  }
  if (input.top_income[0]) income += `. The largest source was ${input.top_income[0].name} at ${formatUsd(input.top_income[0].cents)}`;
  bullets.push(`${income}.`);

  let costs = `Costs and expenses totaled ${formatUsd(input.expenses_cents)}`;
  if (input.prior_expenses_cents !== null) {
    const delta = input.expenses_cents - input.prior_expenses_cents;
    costs += `, ${direction(delta)} ${formatUsd(Math.abs(delta))} from the prior month`;
  }
  const top = input.top_expenses.slice(0, 2);
  if (top.length > 0) {
    costs += `. The largest ${top.length === 1 ? "category was" : "categories were"} ${top
      .map((e) => `${e.name} at ${formatUsd(e.cents)}`)
      .join(" and ")}`;
  }
  bullets.push(`${costs}.`);

  let net = `Net ${input.net_income_cents >= 0 ? "income" : "loss"} for the month was ${formatUsd(Math.abs(input.net_income_cents))}`;
  if (input.ytd_net_income_cents !== null) {
    net += `, bringing the year to date to a net ${input.ytd_net_income_cents >= 0 ? "income" : "loss"} of ${formatUsd(Math.abs(input.ytd_net_income_cents))}`;
  }
  bullets.push(`${net}.`);

  if (input.cash_cents !== null) {
    let cash = `Cash in the bank at month end was ${formatUsd(input.cash_cents)}`;
    if (input.prior_cash_cents !== null) {
      const delta = input.cash_cents - input.prior_cash_cents;
      cash += `, ${direction(delta)} ${formatUsd(Math.abs(delta))} from the prior month end`;
    }
    bullets.push(`${cash}.`);
  }

  const open: string[] = [];
  if (input.open_client_questions > 0)
    open.push(`${input.open_client_questions} open ${input.open_client_questions === 1 ? "question" : "questions"} for you`);
  if (input.unclassified_cents !== 0) open.push(`${formatUsd(Math.abs(input.unclassified_cents))} waiting to be classified`);
  if (input.unreconciled_accounts > 0)
    open.push(`${plural(input.unreconciled_accounts, "account")} still being reconciled`);
  if (open.length > 0) {
    bullets.push(`These figures are preliminary in a few places: ${open.join(", ")}. Totals may move once those are settled.`);
  }

  return bullets.slice(0, 5).map(noEmDash);
}
