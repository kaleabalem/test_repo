/**
 * Monthly financial package: statements and summaries built from `report_lines`.
 * Pure functions, no I/O, safe on server and client.
 *
 * Where the numbers come from
 *   Every figure is a `report_lines` amount (one row of the QBO Profit and Loss or
 *   Balance Sheet export for one entity and one month) or a subtotal of such rows.
 *   Nothing here estimates, allocates or balances anything.
 *
 * Sign handling
 *   Profit and Loss lines are stored the way QBO prints them: positive in the
 *   natural direction of their section. Income and Other Income are positive when
 *   money came in. Cost of Goods Sold, Expenses and Other Expenses are positive
 *   when money went out. A negative amount is a contra line inside its section (a
 *   refund against income, a credit against an expense) and lowers that section's
 *   subtotal. So:
 *     Gross Profit         = Income - Cost of Goods Sold
 *     Net Operating Income = Gross Profit - Expenses
 *     Net Income           = Net Operating Income + Other Income - Other Expenses
 *
 *   Balance Sheet lines are also positive at their natural balance: an asset is
 *   positive, a card balance is a positive liability, owner draws are negative
 *   equity. The statement is in balance when Assets - (Liabilities + Equity) is
 *   exactly zero. When it is not, the difference is reported to the cent and no
 *   line is ever added to close it.
 *
 * Entities
 *   A statement is for one entity. The only place two entities meet is
 *   `buildCombined`, which keeps a column per entity, removes the lines flagged
 *   `is_intercompany` in an Eliminations column and never includes an entity
 *   flagged `is_excluded`.
 */

import type {
  Account,
  AccountPeriod,
  CoaAccount,
  Entity,
  HoldItem,
  ID,
  ISODate,
  OpenQuestion,
  PackageSections,
  Period,
  ReportLine,
} from "@/lib/db/types";
import { HOLD_PENDING } from "@/lib/engine/close";
import { figuresOf, type CommentaryInput, type Figure } from "@/lib/engine/commentary";
import { UNCLASSIFIED } from "@/lib/engine/rules";
import { comparePeriods, daysInMonth, maskAccount, periodLabel, plural } from "@/lib/format";

// ---------------------------------------------------------------- shared

export const PNL_SECTIONS = ["Income", "Cost of Goods Sold", "Expenses", "Other Income", "Other Expenses"] as const;
export type PnlSectionName = (typeof PNL_SECTIONS)[number];

export const BS_SECTIONS = ["Assets", "Liabilities", "Equity"] as const;
export type BsSectionName = (typeof BS_SECTIONS)[number];

/** A month figure and its year-to-date figure. YTD is null when the export did not carry one. */
export interface Amounts {
  month_cents: number;
  ytd_cents: number | null;
}

const PNL_ALIASES: Record<string, PnlSectionName> = {
  income: "Income",
  revenue: "Income",
  "cost of goods sold": "Cost of Goods Sold",
  "cost of sales": "Cost of Goods Sold",
  cogs: "Cost of Goods Sold",
  expenses: "Expenses",
  expense: "Expenses",
  "other income": "Other Income",
  "other expenses": "Other Expenses",
  "other expense": "Other Expenses",
};

const BS_ALIASES: Record<string, BsSectionName> = {
  assets: "Assets",
  asset: "Assets",
  liabilities: "Liabilities",
  liability: "Liabilities",
  equity: "Equity",
};

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

export function pnlSectionOf(section: string): PnlSectionName | null {
  return PNL_ALIASES[norm(section)] ?? null;
}

export function bsSectionOf(section: string): BsSectionName | null {
  return BS_ALIASES[norm(section)] ?? null;
}

const sum = (xs: number[]): number => xs.reduce((s, x) => s + x, 0);

/** A total is unknown as soon as one of its parts is unknown. It is never treated as zero. */
const sumNullable = (xs: (number | null)[]): number | null => (xs.some((x) => x === null) ? null : sum(xs as number[]));

const addNullable = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : a + b);

const minus = (a: Amounts, b: Amounts): Amounts => ({
  month_cents: a.month_cents - b.month_cents,
  ytd_cents: a.ytd_cents === null || b.ytd_cents === null ? null : a.ytd_cents - b.ytd_cents,
});

const plus = (a: Amounts, b: Amounts): Amounts => ({
  month_cents: a.month_cents + b.month_cents,
  ytd_cents: addNullable(a.ytd_cents, b.ytd_cents),
});

/** Report order: the export's own order. Array.sort is stable, so ties keep the input order. */
const inOrder = (lines: ReportLine[]): ReportLine[] => [...lines].sort((a, b) => a.sort_order - b.sort_order);

// ---------------------------------------------------------------- profit and loss

export interface PnlAccount extends Amounts {
  name: string;
}

export interface PnlSection extends Amounts {
  name: PnlSectionName;
  accounts: PnlAccount[];
}

export interface Pnl {
  /** False when no Profit and Loss lines were supplied. The UI then says so instead of printing zeros. */
  has_data: boolean;
  /** True when every line carries a year-to-date figure. */
  has_ytd: boolean;
  /** Always the five sections, in statement order. A section with no accounts is empty, not missing. */
  sections: PnlSection[];
  income: Amounts;
  cogs: Amounts;
  gross_profit: Amounts;
  expenses: Amounts;
  net_operating_income: Amounts;
  other_income: Amounts;
  other_expenses: Amounts;
  net_income: Amounts;
  /** Lines whose section is not one of the five. They are in no total, and the UI flags them. */
  unrecognized: { section: string; name: string; month_cents: number }[];
}

/**
 * Profit and Loss for one entity and one month (pass that month's lines only).
 * Lines that share a section and an account name (for example the same account
 * under two project tags) are shown as one account.
 */
export function buildPnl(lines: ReportLine[]): Pnl {
  const rows = inOrder(lines.filter((l) => l.report === "pnl"));
  const sections: PnlSection[] = PNL_SECTIONS.map((name) => ({ name, accounts: [], month_cents: 0, ytd_cents: 0 }));
  const unrecognized: Pnl["unrecognized"] = [];

  for (const l of rows) {
    const name = pnlSectionOf(l.section);
    if (!name) {
      unrecognized.push({ section: l.section, name: l.account_name, month_cents: l.amount_cents });
      continue;
    }
    const section = sections[PNL_SECTIONS.indexOf(name)];
    const existing = section.accounts.find((a) => a.name === l.account_name);
    if (existing) {
      existing.month_cents += l.amount_cents;
      existing.ytd_cents = addNullable(existing.ytd_cents, l.ytd_cents);
    } else {
      section.accounts.push({ name: l.account_name, month_cents: l.amount_cents, ytd_cents: l.ytd_cents });
    }
  }
  for (const s of sections) {
    s.month_cents = sum(s.accounts.map((a) => a.month_cents));
    s.ytd_cents = sumNullable(s.accounts.map((a) => a.ytd_cents));
  }

  const total = (name: PnlSectionName): Amounts => {
    const s = sections[PNL_SECTIONS.indexOf(name)];
    return { month_cents: s.month_cents, ytd_cents: s.ytd_cents };
  };
  const income = total("Income");
  const cogs = total("Cost of Goods Sold");
  const expenses = total("Expenses");
  const other_income = total("Other Income");
  const other_expenses = total("Other Expenses");
  const gross_profit = minus(income, cogs);
  const net_operating_income = minus(gross_profit, expenses);
  const net_income = minus(plus(net_operating_income, other_income), other_expenses);

  return {
    has_data: rows.length > 0,
    has_ytd: rows.length > 0 && rows.every((l) => l.ytd_cents !== null),
    sections,
    income,
    cogs,
    gross_profit,
    expenses,
    net_operating_income,
    other_income,
    other_expenses,
    net_income,
    unrecognized,
  };
}

/** One printed row of a statement. The HTML preview and the PDF both render these, so they cannot drift apart. */
export interface StatementRow {
  kind: "section" | "account" | "subtotal" | "total" | "grand_total";
  label: string;
  /** Null on section headings. */
  month_cents: number | null;
  ytd_cents: number | null;
}

/** The Profit and Loss as printed: sections with their accounts, subtotals, and the three profit lines. */
export function pnlRows(pnl: Pnl): StatementRow[] {
  const rows: StatementRow[] = [];
  const section = (name: PnlSectionName) => {
    const s = pnl.sections[PNL_SECTIONS.indexOf(name)];
    if (s.accounts.length === 0) return;
    rows.push({ kind: "section", label: s.name, month_cents: null, ytd_cents: null });
    for (const a of s.accounts) rows.push({ kind: "account", label: a.name, month_cents: a.month_cents, ytd_cents: a.ytd_cents });
    rows.push({ kind: "subtotal", label: `Total ${s.name}`, month_cents: s.month_cents, ytd_cents: s.ytd_cents });
  };
  const line = (kind: StatementRow["kind"], label: string, a: Amounts) =>
    rows.push({ kind, label, month_cents: a.month_cents, ytd_cents: a.ytd_cents });

  section("Income");
  section("Cost of Goods Sold");
  line("total", "Gross Profit", pnl.gross_profit);
  section("Expenses");
  line("total", "Net Operating Income", pnl.net_operating_income);
  section("Other Income");
  section("Other Expenses");
  line("grand_total", "Net Income", pnl.net_income);
  return rows;
}

// ---------------------------------------------------------------- balance sheet

export interface BsAccount {
  name: string;
  cents: number;
  is_intercompany: boolean;
}

export interface BsSection {
  name: BsSectionName;
  accounts: BsAccount[];
  total_cents: number;
}

export interface BalanceSheet {
  has_data: boolean;
  sections: BsSection[];
  assets_cents: number;
  liabilities_cents: number;
  equity_cents: number;
  liabilities_and_equity_cents: number;
  /** Assets - (Liabilities + Equity), to the cent. Zero means in balance. Never plugged. */
  difference_cents: number;
  balanced: boolean;
  /** Lines whose section is not Assets, Liabilities or Equity. They are in no total, and the UI flags them. */
  unrecognized: { section: string; name: string; cents: number }[];
}

/** Balance Sheet for one entity at one month end (pass that month's lines only). */
export function buildBalanceSheet(lines: ReportLine[]): BalanceSheet {
  const rows = inOrder(lines.filter((l) => l.report === "balance_sheet"));
  const sections: BsSection[] = BS_SECTIONS.map((name) => ({ name, accounts: [], total_cents: 0 }));
  const unrecognized: BalanceSheet["unrecognized"] = [];

  for (const l of rows) {
    const name = bsSectionOf(l.section);
    if (!name) {
      unrecognized.push({ section: l.section, name: l.account_name, cents: l.amount_cents });
      continue;
    }
    const section = sections[BS_SECTIONS.indexOf(name)];
    const existing = section.accounts.find((a) => a.name === l.account_name && a.is_intercompany === l.is_intercompany);
    if (existing) existing.cents += l.amount_cents;
    else section.accounts.push({ name: l.account_name, cents: l.amount_cents, is_intercompany: l.is_intercompany });
  }
  for (const s of sections) s.total_cents = sum(s.accounts.map((a) => a.cents));

  const [assets, liabilities, equity] = sections.map((s) => s.total_cents);
  const difference = assets - (liabilities + equity);
  return {
    has_data: rows.length > 0,
    sections,
    assets_cents: assets,
    liabilities_cents: liabilities,
    equity_cents: equity,
    liabilities_and_equity_cents: liabilities + equity,
    difference_cents: difference,
    balanced: difference === 0,
    unrecognized,
  };
}

/** The Balance Sheet as printed. The balance check is rendered separately, from `difference_cents`. */
export function balanceSheetRows(bs: BalanceSheet): StatementRow[] {
  const rows: StatementRow[] = [];
  for (const s of bs.sections) {
    rows.push({ kind: "section", label: s.name, month_cents: null, ytd_cents: null });
    for (const a of s.accounts) rows.push({ kind: "account", label: a.name, month_cents: a.cents, ytd_cents: null });
    rows.push({
      kind: s.name === "Assets" ? "total" : "subtotal",
      label: `Total ${s.name}`,
      month_cents: s.total_cents,
      ytd_cents: null,
    });
  }
  rows.push({
    kind: "grand_total",
    label: "Total Liabilities and Equity",
    month_cents: bs.liabilities_and_equity_cents,
    ytd_cents: null,
  });
  return rows;
}

// ---------------------------------------------------------------- project / tour P&L

export interface ProjectAmounts {
  /** One figure per project, in the order of `projects`. */
  by_project: number[];
  total_cents: number;
}

export interface ProjectPnl {
  /** False when no Profit and Loss line carries a project tag. */
  has_data: boolean;
  projects: string[];
  sections: (ProjectAmounts & { name: PnlSectionName; accounts: (ProjectAmounts & { name: string })[] })[];
  gross_profit: ProjectAmounts;
  net_operating_income: ProjectAmounts;
  net_income: ProjectAmounts;
  /** Lines with no project tag. They are in the entity P&L and are not part of this breakdown. */
  untagged: { lines: number; net_income_cents: number };
}

/**
 * Month P&L by `project` tag (a tour, a release, a job), one column per tag, for
 * the lines that carry one. Untagged lines are counted and left out, so the
 * project columns do not add up to the entity P&L unless every line is tagged.
 */
export function buildProjectPnl(lines: ReportLine[]): ProjectPnl {
  const rows = inOrder(lines.filter((l) => l.report === "pnl" && pnlSectionOf(l.section) !== null));
  const tagOf = (l: ReportLine) => (l.project ?? "").trim();
  const tagged = rows.filter((l) => tagOf(l) !== "");
  const untaggedLines = rows.filter((l) => tagOf(l) === "");
  const projects = [...new Set(tagged.map(tagOf))];
  const zeros = () => projects.map(() => 0);

  const sections: ProjectPnl["sections"] = PNL_SECTIONS.map((name) => ({ name, accounts: [], by_project: zeros(), total_cents: 0 }));
  for (const l of tagged) {
    const section = sections[PNL_SECTIONS.indexOf(pnlSectionOf(l.section)!)];
    let account = section.accounts.find((a) => a.name === l.account_name);
    if (!account) {
      account = { name: l.account_name, by_project: zeros(), total_cents: 0 };
      section.accounts.push(account);
    }
    const col = projects.indexOf(tagOf(l));
    account.by_project[col] += l.amount_cents;
    account.total_cents += l.amount_cents;
    section.by_project[col] += l.amount_cents;
    section.total_cents += l.amount_cents;
  }

  const of = (name: PnlSectionName) => sections[PNL_SECTIONS.indexOf(name)];
  const combine = (fn: (get: (name: PnlSectionName) => number) => number): ProjectAmounts => ({
    by_project: projects.map((_, i) => fn((name) => of(name).by_project[i])),
    total_cents: fn((name) => of(name).total_cents),
  });
  const gross = (g: (n: PnlSectionName) => number) => g("Income") - g("Cost of Goods Sold");
  const operating = (g: (n: PnlSectionName) => number) => gross(g) - g("Expenses");
  const net = (g: (n: PnlSectionName) => number) => operating(g) + g("Other Income") - g("Other Expenses");

  return {
    has_data: tagged.length > 0,
    projects,
    sections,
    gross_profit: combine(gross),
    net_operating_income: combine(operating),
    net_income: combine(net),
    untagged: { lines: untaggedLines.length, net_income_cents: buildPnl(untaggedLines).net_income.month_cents },
  };
}

export interface ProjectRow {
  kind: StatementRow["kind"];
  label: string;
  /** Null on section headings. */
  by_project: number[] | null;
  total_cents: number | null;
}

/** The project P&L as printed. */
export function projectPnlRows(p: ProjectPnl): ProjectRow[] {
  const rows: ProjectRow[] = [];
  const section = (name: PnlSectionName) => {
    const s = p.sections[PNL_SECTIONS.indexOf(name)];
    if (s.accounts.length === 0) return;
    rows.push({ kind: "section", label: s.name, by_project: null, total_cents: null });
    for (const a of s.accounts) rows.push({ kind: "account", label: a.name, by_project: a.by_project, total_cents: a.total_cents });
    rows.push({ kind: "subtotal", label: `Total ${s.name}`, by_project: s.by_project, total_cents: s.total_cents });
  };
  const line = (kind: ProjectRow["kind"], label: string, a: ProjectAmounts) =>
    rows.push({ kind, label, by_project: a.by_project, total_cents: a.total_cents });

  section("Income");
  section("Cost of Goods Sold");
  line("total", "Gross Profit", p.gross_profit);
  section("Expenses");
  line("total", "Net Operating Income", p.net_operating_income);
  section("Other Income");
  section("Other Expenses");
  line("grand_total", "Net Income", p.net_income);
  return rows;
}

// ---------------------------------------------------------------- cash and working capital

/**
 * How a balance sheet line is classified for the cash and working capital summary.
 *
 * Rule 1, QBO account type. When the entity's chart of accounts has an account
 * with the same name, its type decides:
 *   Bank                                                       cash (also a current asset)
 *   Accounts Receivable, Other Current Assets                  current asset
 *   Fixed Assets, Other Assets                                 non-current asset
 *   Credit Card, Accounts Payable, Other Current Liabilities   current liability
 *   Long Term Liabilities                                      non-current liability
 *
 * Rule 2, account name. Used only when the chart of accounts has no type for the
 * line. Every line classified this way is listed in `classified_by_name`, so the
 * CPA can see which lines rest on a name rather than on a QBO type:
 *   Assets       "checking", "savings", "money market", "cash" or "bank" in the name is cash.
 *                Equipment, furniture, vehicles, buildings, land, leasehold improvements,
 *                accumulated depreciation, security deposits, intangibles, goodwill and
 *                anything named long term are non-current. Everything else is current.
 *   Liabilities  loans, mortgages, notes payable and anything named long term are
 *                non-current. Everything else is current.
 *
 * Cash            = sum of the cash lines
 * Working capital = current assets (cash included) - current liabilities
 */
export type BsClass = "cash" | "current_asset" | "noncurrent_asset" | "current_liability" | "noncurrent_liability";

export interface ClassifiedLine {
  name: string;
  cents: number;
  class: BsClass;
  /** What decided the class: the QBO account type, or the account name when no type was on file. */
  basis: "account_type" | "name";
  account_type: string | null;
}

const CASH_NAME = /\b(checking|savings|money market|cash|bank)\b/i;
const NONCURRENT_ASSET_NAME =
  /equipment|furniture|vehicle|building|\bland\b|leasehold|accumulated depreciation|fixed asset|security deposit|intangible|goodwill|long[- ]term/i;
const NONCURRENT_LIABILITY_NAME = /\bloans?\b|mortgage|notes? payable|long[- ]term/i;

function classOfType(section: BsSectionName, accountType: string): BsClass | null {
  const t = norm(accountType);
  if (section === "Assets") {
    if (t === "bank") return "cash";
    if (t.includes("receivable") || t.startsWith("other current asset")) return "current_asset";
    if (t.startsWith("fixed asset") || t.startsWith("other asset")) return "noncurrent_asset";
  }
  if (section === "Liabilities") {
    if (t === "credit card" || t.includes("payable") || t.startsWith("other current liabilit")) return "current_liability";
    if (/^long[- ]term liabilit/.test(t)) return "noncurrent_liability";
  }
  return null;
}

function classOfName(section: BsSectionName, name: string): BsClass {
  if (section === "Assets") {
    if (NONCURRENT_ASSET_NAME.test(name)) return "noncurrent_asset";
    return CASH_NAME.test(name) ? "cash" : "current_asset";
  }
  return NONCURRENT_LIABILITY_NAME.test(name) ? "noncurrent_liability" : "current_liability";
}

type CoaTypes = Pick<CoaAccount, "name" | "account_type">[];

/** Classify the asset and liability lines of one balance sheet. Equity lines are not classified. */
export function classifyBalanceSheet(lines: ReportLine[], coa: CoaTypes = []): ClassifiedLine[] {
  const typeByName = new Map(coa.map((a) => [norm(a.name), a.account_type]));
  const out: ClassifiedLine[] = [];
  for (const l of inOrder(lines.filter((x) => x.report === "balance_sheet"))) {
    const section = bsSectionOf(l.section);
    if (section !== "Assets" && section !== "Liabilities") continue;
    const accountType = typeByName.get(norm(l.account_name)) ?? null;
    const byType = accountType ? classOfType(section, accountType) : null;
    const cls = byType ?? classOfName(section, l.account_name);
    const existing = out.find((x) => x.name === l.account_name && x.class === cls);
    if (existing) {
      existing.cents += l.amount_cents;
      continue;
    }
    out.push({
      name: l.account_name,
      cents: l.amount_cents,
      class: cls,
      basis: byType ? "account_type" : "name",
      account_type: accountType,
    });
  }
  return out;
}

export interface CashSummary {
  /** False when there is no balance sheet for the month. Every figure is then null. */
  has_data: boolean;
  /** False when there is no balance sheet for the prior month end. */
  has_prior: boolean;
  cash_accounts: { name: string; cents: number; prior_cents: number | null }[];
  /** Null when there is no balance sheet, or no line on it is a bank account. */
  cash_cents: number | null;
  prior_cash_cents: number | null;
  change_in_cash_cents: number | null;
  /** Cash included. */
  current_assets: ClassifiedLine[];
  current_assets_cents: number | null;
  prior_current_assets_cents: number | null;
  current_liabilities: ClassifiedLine[];
  current_liabilities_cents: number | null;
  prior_current_liabilities_cents: number | null;
  working_capital_cents: number | null;
  prior_working_capital_cents: number | null;
  change_in_working_capital_cents: number | null;
  /** Current assets other than cash, each with its balance at the prior month end. */
  other_current_assets: WorkingCapitalLine[];
  /** Current liabilities, each with its balance at the prior month end. */
  current_liability_lines: WorkingCapitalLine[];
  /**
   * Working capital lines on the prior month end balance sheet that are not on
   * this month's. They are part of the prior totals, so the summary names them
   * instead of leaving a prior column that does not foot.
   */
  prior_only: { name: string; cents: number }[];
  /** Lines classified by rule 2 (account name) because the chart of accounts has no type for them. */
  classified_by_name: string[];
}

/** One working capital line. `prior_cents` is null when the prior month end balance sheet has no such line. */
export interface WorkingCapitalLine {
  name: string;
  cents: number;
  prior_cents: number | null;
}

/**
 * Cash (bank accounts), the change in cash against the prior month end, and
 * working capital, from this month's and the prior month's balance sheet lines.
 * See `BsClass` for the classification rule. The optional chart of accounts
 * supplies the QBO account types for rule 1.
 */
export function buildCashSummary(currentBs: ReportLine[], priorBs: ReportLine[], coa: CoaTypes = []): CashSummary {
  const cur = classifyBalanceSheet(currentBs, coa);
  const prior = classifyBalanceSheet(priorBs, coa);
  const hasData = currentBs.some((l) => l.report === "balance_sheet");
  const hasPrior = priorBs.some((l) => l.report === "balance_sheet");

  const isCurrentAsset = (l: ClassifiedLine) => l.class === "cash" || l.class === "current_asset";
  const isCurrentLiability = (l: ClassifiedLine) => l.class === "current_liability";
  const cashOf = (rows: ClassifiedLine[]) => rows.filter((l) => l.class === "cash");
  const total = (rows: ClassifiedLine[]) => sum(rows.map((l) => l.cents));

  const cashRows = cashOf(cur);
  const priorCashRows = cashOf(prior);
  const cash = hasData && cashRows.length > 0 ? total(cashRows) : null;
  const priorCash = hasPrior && priorCashRows.length > 0 ? total(priorCashRows) : null;

  const currentAssets = cur.filter(isCurrentAsset);
  const currentLiabilities = cur.filter(isCurrentLiability);
  const priorAssets = hasPrior ? total(prior.filter(isCurrentAsset)) : null;
  const priorLiabilities = hasPrior ? total(prior.filter(isCurrentLiability)) : null;
  const wc = hasData ? total(currentAssets) - total(currentLiabilities) : null;
  const priorWc = priorAssets !== null && priorLiabilities !== null ? priorAssets - priorLiabilities : null;

  // Pair each line with the same account in the same group at the prior month end.
  const sameGroup = (a: ClassifiedLine, b: ClassifiedLine) =>
    a.name === b.name && isCurrentAsset(a) === isCurrentAsset(b) && isCurrentLiability(a) === isCurrentLiability(b);
  const withPrior = (l: ClassifiedLine): WorkingCapitalLine => ({
    name: l.name,
    cents: l.cents,
    prior_cents: hasPrior ? (prior.find((p) => sameGroup(p, l))?.cents ?? null) : null,
  });
  const inWorkingCapital = (l: ClassifiedLine) => isCurrentAsset(l) || isCurrentLiability(l);
  const priorOnly = hasData && hasPrior ? prior.filter((p) => inWorkingCapital(p) && !cur.some((c) => sameGroup(c, p))) : [];

  return {
    has_data: hasData,
    has_prior: hasPrior,
    cash_accounts: cashRows.map((l) => ({
      name: l.name,
      cents: l.cents,
      prior_cents: hasPrior ? (priorCashRows.find((p) => p.name === l.name)?.cents ?? null) : null,
    })),
    cash_cents: cash,
    prior_cash_cents: priorCash,
    change_in_cash_cents: cash !== null && priorCash !== null ? cash - priorCash : null,
    current_assets: currentAssets,
    current_assets_cents: hasData ? total(currentAssets) : null,
    prior_current_assets_cents: priorAssets,
    current_liabilities: currentLiabilities,
    current_liabilities_cents: hasData ? total(currentLiabilities) : null,
    prior_current_liabilities_cents: priorLiabilities,
    working_capital_cents: wc,
    prior_working_capital_cents: priorWc,
    change_in_working_capital_cents: wc !== null && priorWc !== null ? wc - priorWc : null,
    other_current_assets: currentAssets.filter((l) => l.class !== "cash").map(withPrior),
    current_liability_lines: currentLiabilities.map(withPrior),
    prior_only: priorOnly.map((l) => ({ name: l.name, cents: l.cents })),
    classified_by_name: cur.filter((l) => l.basis === "name").map((l) => l.name),
  };
}

export interface WorkingCapitalRow {
  kind: "account" | "subtotal" | "total";
  label: string;
  cents: number | null;
  prior_cents: number | null;
}

/**
 * The working capital table as printed: cash, each other current asset, the
 * current assets subtotal, each current liability, its subtotal, then working
 * capital. Every line is a balance sheet line, so a movement the commentary
 * mentions (receivables, payables, a card balance) can be found in the package.
 */
export function workingCapitalRows(cash: CashSummary): WorkingCapitalRow[] {
  if (!cash.has_data) return [];
  const line = (l: WorkingCapitalLine): WorkingCapitalRow => ({ kind: "account", label: l.name, cents: l.cents, prior_cents: l.prior_cents });
  return [
    ...(cash.cash_cents !== null
      ? [{ kind: "account" as const, label: "Cash in bank", cents: cash.cash_cents, prior_cents: cash.prior_cash_cents }]
      : []),
    ...cash.other_current_assets.map(line),
    { kind: "subtotal", label: "Current assets", cents: cash.current_assets_cents, prior_cents: cash.prior_current_assets_cents },
    ...cash.current_liability_lines.map(line),
    { kind: "subtotal", label: "Less: current liabilities", cents: cash.current_liabilities_cents, prior_cents: cash.prior_current_liabilities_cents },
    { kind: "total", label: "Working capital", cents: cash.working_capital_cents, prior_cents: cash.prior_working_capital_cents },
  ];
}

// ---------------------------------------------------------------- combined view

export interface EntityReport {
  entity: Pick<Entity, "id" | "name" | "short_name" | "is_excluded">;
  /** That entity's report lines for the month (P&L and balance sheet). */
  lines: ReportLine[];
}

export interface CombinedAmounts {
  /** One figure per included entity, in the order of `entities`. */
  by_entity: number[];
  /** What the Eliminations column removes. Zero on anything that is not intercompany. */
  eliminations_cents: number;
  /** Entity columns plus eliminations. */
  combined_cents: number;
}

export interface CombinedRow extends CombinedAmounts {
  name: string;
  is_intercompany: boolean;
  /** P&L only. Null on the balance sheet, and when a line had no year-to-date figure. */
  combined_ytd_cents: number | null;
}

export interface CombinedSection extends CombinedAmounts {
  name: string;
  rows: CombinedRow[];
  combined_ytd_cents: number | null;
}

export interface CombinedTotal extends CombinedAmounts {
  combined_ytd_cents: number | null;
}

export interface CombinedView {
  /** Included entities, one column each. */
  entities: { id: ID; name: string; short_name: string }[];
  /** Entities left out because they are flagged excluded. Named so the reader knows what is not here. */
  excluded: string[];
  /** Included entities with no P&L or no balance sheet for the month. Their column is empty, not zero. */
  missing_pnl: string[];
  missing_balance_sheet: string[];
  pnl: {
    has_data: boolean;
    has_ytd: boolean;
    sections: CombinedSection[];
    gross_profit: CombinedTotal;
    net_operating_income: CombinedTotal;
    net_income: CombinedTotal;
  };
  balance_sheet: {
    has_data: boolean;
    sections: CombinedSection[];
    liabilities_and_equity: CombinedTotal;
    /** Assets - (Liabilities + Equity) for every column. The combined figure is the check. */
    difference: CombinedTotal;
    balanced: boolean;
    /**
     * Zero when the intercompany assets removed equal the intercompany liabilities
     * and equity removed. When it is not zero the two sides were not paired or do
     * not agree, and the combined balance sheet is out of balance by this amount.
     */
    eliminations_difference_cents: number;
  };
  /** Every line the Eliminations column removes, with the entity it came from. */
  eliminated: { entity: string; report: ReportLine["report"]; section: string; name: string; cents: number }[];
}

function combineStatement(
  included: EntityReport[],
  report: ReportLine["report"],
  sectionNames: readonly string[],
  sectionOf: (s: string) => string | null,
): CombinedSection[] {
  const n = included.length;
  const sections: CombinedSection[] = sectionNames.map((name) => ({
    name,
    rows: [],
    by_entity: Array.from({ length: n }, () => 0),
    eliminations_cents: 0,
    combined_cents: 0,
    combined_ytd_cents: report === "pnl" ? 0 : null,
  }));

  included.forEach((r, col) => {
    for (const l of inOrder(r.lines.filter((x) => x.report === report))) {
      const name = sectionOf(l.section);
      if (!name) continue;
      const section = sections[sectionNames.indexOf(name)];
      let row = section.rows.find((x) => x.name === l.account_name && x.is_intercompany === l.is_intercompany);
      if (!row) {
        row = {
          name: l.account_name,
          is_intercompany: l.is_intercompany,
          by_entity: Array.from({ length: n }, () => 0),
          eliminations_cents: 0,
          combined_cents: 0,
          combined_ytd_cents: report === "pnl" ? 0 : null,
        };
        section.rows.push(row);
      }
      row.by_entity[col] += l.amount_cents;
      // An intercompany line is removed in full, so it adds nothing to the combined year to date either.
      if (report === "pnl" && !l.is_intercompany) row.combined_ytd_cents = addNullable(row.combined_ytd_cents, l.ytd_cents);
    }
  });

  for (const s of sections) {
    for (const row of s.rows) {
      const entityTotal = sum(row.by_entity);
      row.eliminations_cents = row.is_intercompany ? -entityTotal : 0;
      row.combined_cents = entityTotal + row.eliminations_cents;
      row.by_entity.forEach((v, i) => (s.by_entity[i] += v));
      s.eliminations_cents += row.eliminations_cents;
      s.combined_cents += row.combined_cents;
    }
    if (report === "pnl") s.combined_ytd_cents = sumNullable(s.rows.map((r) => r.combined_ytd_cents));
  }
  return sections;
}

function combineTotals(
  sections: CombinedSection[],
  n: number,
  fn: (get: (name: string) => number) => number,
  withYtd: boolean,
): CombinedTotal {
  const of = (name: string) => sections.find((s) => s.name === name)!;
  const ytdParts = sections.map((s) => s.combined_ytd_cents);
  return {
    by_entity: Array.from({ length: n }, (_, i) => fn((name) => of(name).by_entity[i])),
    eliminations_cents: fn((name) => of(name).eliminations_cents),
    combined_cents: fn((name) => of(name).combined_cents),
    combined_ytd_cents: withYtd && ytdParts.every((v) => v !== null) ? fn((name) => of(name).combined_ytd_cents ?? 0) : null,
  };
}

/**
 * The optional Combined View for a client with several entities: a column per
 * entity, an Eliminations column that removes every line flagged
 * `is_intercompany`, and a Combined total. This is the only place intercompany
 * lines are eliminated. Entities flagged `is_excluded` are never included.
 *
 * Nothing is forced to agree. If the intercompany receivables and payables do
 * not offset, the combined balance sheet shows the exact difference.
 */
export function buildCombined(entityReports: EntityReport[]): CombinedView {
  const included = entityReports.filter((r) => !r.entity.is_excluded);
  const n = included.length;
  const has = (r: EntityReport, report: ReportLine["report"]) => r.lines.some((l) => l.report === report);

  const pnlSections = combineStatement(included, "pnl", PNL_SECTIONS, pnlSectionOf);
  const bsSections = combineStatement(included, "balance_sheet", BS_SECTIONS, bsSectionOf);
  const pnlHasYtd = included.every((r) => r.lines.filter((l) => l.report === "pnl").every((l) => l.ytd_cents !== null));

  const gross = (g: (name: string) => number) => g("Income") - g("Cost of Goods Sold");
  const operating = (g: (name: string) => number) => gross(g) - g("Expenses");
  const net = (g: (name: string) => number) => operating(g) + g("Other Income") - g("Other Expenses");
  const difference = combineTotals(bsSections, n, (g) => g("Assets") - (g("Liabilities") + g("Equity")), false);

  const eliminated: CombinedView["eliminated"] = [];
  for (const r of included) {
    for (const l of inOrder(r.lines)) {
      const known = l.report === "pnl" ? pnlSectionOf(l.section) : bsSectionOf(l.section);
      if (l.is_intercompany && known) {
        eliminated.push({ entity: r.entity.short_name, report: l.report, section: known, name: l.account_name, cents: l.amount_cents });
      }
    }
  }

  return {
    entities: included.map((r) => ({ id: r.entity.id, name: r.entity.name, short_name: r.entity.short_name })),
    excluded: entityReports.filter((r) => r.entity.is_excluded).map((r) => r.entity.name),
    missing_pnl: included.filter((r) => !has(r, "pnl")).map((r) => r.entity.short_name),
    missing_balance_sheet: included.filter((r) => !has(r, "balance_sheet")).map((r) => r.entity.short_name),
    pnl: {
      has_data: included.some((r) => has(r, "pnl")),
      has_ytd: pnlHasYtd,
      sections: pnlSections,
      gross_profit: combineTotals(pnlSections, n, gross, true),
      net_operating_income: combineTotals(pnlSections, n, operating, true),
      net_income: combineTotals(pnlSections, n, net, true),
    },
    balance_sheet: {
      has_data: included.some((r) => has(r, "balance_sheet")),
      sections: bsSections,
      liabilities_and_equity: combineTotals(bsSections, n, (g) => g("Liabilities") + g("Equity"), false),
      difference,
      balanced: difference.combined_cents === 0,
      eliminations_difference_cents: difference.eliminations_cents,
    },
    eliminated,
  };
}

/**
 * The combined statement's lines as one list: every included entity's lines with
 * the intercompany lines removed. Feeding these to `buildPnl`, `buildBalanceSheet`
 * or `buildCashSummary` gives totals equal to the Combined column.
 */
export function combinedLines(entityReports: EntityReport[]): ReportLine[] {
  return entityReports.filter((r) => !r.entity.is_excluded).flatMap((r) => r.lines.filter((l) => !l.is_intercompany));
}

export interface CombinedPrintRow {
  kind: StatementRow["kind"];
  label: string;
  is_intercompany: boolean;
  /** Null on section headings. */
  amounts: (CombinedAmounts & { combined_ytd_cents: number | null }) | null;
}

function combinedSectionRows(s: CombinedSection, subtotalKind: StatementRow["kind"] = "subtotal"): CombinedPrintRow[] {
  if (s.rows.length === 0) return [];
  return [
    { kind: "section", label: s.name, is_intercompany: false, amounts: null },
    ...s.rows.map((r): CombinedPrintRow => ({ kind: "account", label: r.name, is_intercompany: r.is_intercompany, amounts: r })),
    { kind: subtotalKind, label: `Total ${s.name}`, is_intercompany: false, amounts: s },
  ];
}

/** The combined P&L as printed. */
export function combinedPnlRows(c: CombinedView): CombinedPrintRow[] {
  const of = (name: PnlSectionName) => c.pnl.sections[PNL_SECTIONS.indexOf(name)];
  const total = (kind: StatementRow["kind"], label: string, amounts: CombinedTotal): CombinedPrintRow => ({
    kind,
    label,
    is_intercompany: false,
    amounts,
  });
  return [
    ...combinedSectionRows(of("Income")),
    ...combinedSectionRows(of("Cost of Goods Sold")),
    total("total", "Gross Profit", c.pnl.gross_profit),
    ...combinedSectionRows(of("Expenses")),
    total("total", "Net Operating Income", c.pnl.net_operating_income),
    ...combinedSectionRows(of("Other Income")),
    ...combinedSectionRows(of("Other Expenses")),
    total("grand_total", "Net Income", c.pnl.net_income),
  ];
}

/** The combined balance sheet as printed. The check is rendered separately, from `balance_sheet.difference`. */
export function combinedBalanceSheetRows(c: CombinedView): CombinedPrintRow[] {
  const [assets, liabilities, equity] = c.balance_sheet.sections;
  return [
    ...combinedSectionRows(assets, "total"),
    ...combinedSectionRows(liabilities),
    ...combinedSectionRows(equity),
    {
      kind: "grand_total",
      label: "Total Liabilities and Equity",
      is_intercompany: false,
      amounts: c.balance_sheet.liabilities_and_equity,
    },
  ];
}

// ---------------------------------------------------------------- income versus costs by month

export interface TrendPoint {
  period: Period;
  /** Total Income (the Income section). */
  income_cents: number;
  /** Cost of Goods Sold plus Expenses. Other income and other expenses are not in either bar. */
  costs_cents: number;
  net_income_cents: number;
}

/** Income against costs for every month that has P&L lines, oldest first, up to and including `through`. */
export function buildTrend(pnlLines: ReportLine[], through: Period, months = 12): TrendPoint[] {
  const periods = [...new Set(pnlLines.filter((l) => l.report === "pnl").map((l) => l.period))]
    .filter((p) => comparePeriods(p, through) <= 0)
    .sort(comparePeriods)
    .slice(-months);
  return periods.map((period) => {
    const pnl = buildPnl(pnlLines.filter((l) => l.period === period));
    return {
      period,
      income_cents: pnl.income.month_cents,
      costs_cents: pnl.cogs.month_cents + pnl.expenses.month_cents,
      net_income_cents: pnl.net_income.month_cents,
    };
  });
}

// ---------------------------------------------------------------- readiness

export interface Readiness {
  /** Included accounts: active, not excluded. */
  accounts_total: number;
  accounts_reconciled: number;
  /** Included accounts not verified at $0.00 for the month, as "Name ...1234". */
  unreconciled: string[];
  /** Client questions still open: sent and unanswered, or drafted and not yet sent. */
  open_questions: number;
  /** Sent to the client and not yet answered. The only ones a package may mention. */
  open_questions_sent: number;
  /** Drafted, not yet sent. Internal: the client has not received them. */
  open_questions_draft: number;
  /** Total of the amounts all of those questions are about, drafts included. */
  open_questions_cents: number;
  /** Total of the amounts the sent questions are about. */
  open_questions_sent_cents: number;
  /** Pending holds still sitting in Unclassified / Hold, and their total dollars. */
  unclassified_count: number;
  unclassified_cents: number;
  has_pnl: boolean;
  has_balance_sheet: boolean;
}

/**
 * Is this entity (or set of entities, for the Combined View) ready for its
 * package? Three questions: is every included account reconciled to $0.00, are
 * client questions still open, and are dollars still unclassified. Pass only
 * the rows of the entities in question.
 */
export function buildReadiness(input: {
  period: Period;
  accounts: Account[];
  accountPeriods: AccountPeriod[];
  questions: OpenQuestion[];
  holds: HoldItem[];
  reportLines: Pick<ReportLine, "report" | "period">[];
}): Readiness {
  const { period } = input;
  const included = input.accounts.filter((a) => a.is_active && !a.is_excluded);
  const apByAccount = new Map(input.accountPeriods.filter((ap) => ap.period === period).map((ap) => [ap.account_id, ap]));
  const isReconciled = (a: Account) => {
    const ap = apByAccount.get(a.id);
    return Boolean(ap && ap.recon_status === "verified" && (ap.unexplained_cents ?? 0) === 0);
  };
  const unreconciled = included.filter((a) => !isReconciled(a));

  const open = input.questions.filter(
    (q) =>
      q.audience === "client" &&
      (q.status === "open" || q.status === "draft") &&
      (q.period === null || comparePeriods(q.period, period) <= 0),
  );

  const unclassified = input.holds.filter(
    (h) =>
      h.period === period &&
      HOLD_PENDING.includes(h.status) &&
      (h.decided_category ?? h.suggested_category ?? UNCLASSIFIED) === UNCLASSIFIED,
  );

  return {
    accounts_total: included.length,
    accounts_reconciled: included.length - unreconciled.length,
    unreconciled: unreconciled.map((a) => `${a.name} ${maskAccount(a.account_mask)}`),
    open_questions: open.length,
    open_questions_sent: open.filter((q) => q.status === "open").length,
    open_questions_draft: open.filter((q) => q.status === "draft").length,
    open_questions_cents: sum(open.map((q) => Math.abs(q.amount_cents ?? 0))),
    open_questions_sent_cents: sum(open.filter((q) => q.status === "open").map((q) => Math.abs(q.amount_cents ?? 0))),
    unclassified_count: unclassified.length,
    unclassified_cents: sum(unclassified.map((h) => Math.abs(h.amount_cents))),
    has_pnl: input.reportLines.some((l) => l.report === "pnl" && l.period === period),
    has_balance_sheet: input.reportLines.some((l) => l.report === "balance_sheet" && l.period === period),
  };
}

/**
 * What the Open Items callout may tell the client: only questions that were
 * sent to them and are still unanswered. A drafted question has not reached
 * the client, so it is never counted in the package. `drafted` is for the
 * builder, which says how many were left out.
 */
export function clientOpenItems(readiness: Readiness): { count: number; total_cents: number; drafted: number } {
  return {
    count: readiness.open_questions_sent,
    total_cents: readiness.open_questions_sent_cents,
    drafted: readiness.open_questions_draft,
  };
}

// ---------------------------------------------------------------- commentary input

/**
 * The figures the executive commentary may cite, taken from the statements.
 *
 *   income_cents    Total Income (the Income section)
 *   expenses_cents  Cost of Goods Sold plus Expenses
 *   net_income      Net Income, which also carries Other Income and Other Expenses
 *
 * Top expenses are the largest accounts of Cost of Goods Sold, Expenses and Other
 * Expenses. Top income is the largest accounts of Income and Other Income. So an
 * other-income or other-expense account can still be cited by name. An account
 * that is on this month's P&L but not on last month's had no activity last month,
 * so its prior figure is zero. When there is no prior P&L at all, prior figures
 * are null and no comparison is offered.
 */
export function commentaryInputFor(args: {
  entityName: string;
  period: Period;
  pnl: Pnl;
  priorPnl: Pnl | null;
  cash: CashSummary | null;
  openClientQuestions: number;
  unreconciledAccounts: number;
  unclassifiedCents: number;
  notes?: string[];
}): CommentaryInput {
  const { pnl } = args;
  const prior = args.priorPnl && args.priorPnl.has_data ? args.priorPnl : null;
  const costs = (p: Pnl) => p.cogs.month_cents + p.expenses.month_cents;
  const accountsOf = (p: Pnl, names: PnlSectionName[]) =>
    names.flatMap((name) => p.sections[PNL_SECTIONS.indexOf(name)].accounts.map((a) => ({ section: name, ...a })));
  const priorOf = (section: PnlSectionName, name: string): number | null => {
    if (!prior) return null;
    return prior.sections[PNL_SECTIONS.indexOf(section)].accounts.find((a) => a.name === name)?.month_cents ?? 0;
  };
  const largest = <T extends { month_cents: number }>(rows: T[], n: number) =>
    rows
      .filter((r) => r.month_cents > 0)
      .sort((a, b) => b.month_cents - a.month_cents)
      .slice(0, n);

  return {
    entityName: args.entityName,
    period: args.period,
    income_cents: pnl.income.month_cents,
    prior_income_cents: prior ? prior.income.month_cents : null,
    expenses_cents: costs(pnl),
    prior_expenses_cents: prior ? costs(prior) : null,
    net_income_cents: pnl.net_income.month_cents,
    prior_net_income_cents: prior ? prior.net_income.month_cents : null,
    ytd_income_cents: pnl.income.ytd_cents,
    ytd_net_income_cents: pnl.net_income.ytd_cents,
    cash_cents: args.cash?.cash_cents ?? null,
    prior_cash_cents: args.cash?.prior_cash_cents ?? null,
    top_expenses: largest(accountsOf(pnl, ["Cost of Goods Sold", "Expenses", "Other Expenses"]), 5).map((a) => ({
      name: a.name,
      cents: a.month_cents,
      prior_cents: priorOf(a.section, a.name),
    })),
    top_income: largest(accountsOf(pnl, ["Income", "Other Income"]), 3).map((a) => ({ name: a.name, cents: a.month_cents })),
    open_client_questions: args.openClientQuestions,
    unreconciled_accounts: args.unreconciledAccounts,
    unclassified_cents: args.unclassifiedCents,
    notes: args.notes ?? [],
  };
}

/**
 * Every dollar figure the commentary may cite: the figures the commentary is
 * drafted from (this month, last month and the change between them) plus each
 * line, subtotal and summary printed in the package. The commentary editor
 * checks each bullet against this list, so a number the CPA types that does
 * not come from the uploaded reports is flagged before it is sent.
 */
export function packageFigures(args: {
  commentary: CommentaryInput;
  pnl: Pnl;
  balanceSheet: BalanceSheet;
  projectPnl: ProjectPnl;
  cash: CashSummary;
  openItemsCents: number;
  combined?: CombinedView | null;
}): Figure[] {
  const out: Figure[] = [...figuresOf(args.commentary)];
  const month = periodLabel(args.commentary.period, { long: true });
  const add = (label: string, cents: number | null | undefined) => {
    if (cents !== null && cents !== undefined) out.push({ label, cents });
  };

  for (const row of pnlRows(args.pnl)) {
    if (row.kind === "section") continue;
    add(`P&L: ${row.label}, ${month}`, row.month_cents);
    add(`P&L: ${row.label}, year to date`, row.ytd_cents);
  }
  for (const row of balanceSheetRows(args.balanceSheet)) {
    if (row.kind !== "section") add(`Balance sheet: ${row.label}`, row.month_cents);
  }
  if (args.balanceSheet.has_data) add("Balance sheet: difference", args.balanceSheet.difference_cents);

  args.projectPnl.projects.forEach((project, i) => {
    for (const row of projectPnlRows(args.projectPnl)) {
      if (row.by_project) add(`${project}: ${row.label}`, row.by_project[i]);
    }
  });
  for (const row of projectPnlRows(args.projectPnl)) add(`All projects: ${row.label}`, row.total_cents);

  const { cash } = args;
  for (const a of cash.cash_accounts) {
    add(`Cash: ${a.name}`, a.cents);
    add(`Cash: ${a.name}, prior month end`, a.prior_cents);
    if (a.prior_cents !== null) add(`Cash: ${a.name}, change`, a.cents - a.prior_cents);
  }
  add("Cash at month end", cash.cash_cents);
  add("Cash, prior month end", cash.prior_cash_cents);
  add("Change in cash", cash.change_in_cash_cents);
  for (const l of [...cash.other_current_assets, ...cash.current_liability_lines]) {
    add(`Working capital: ${l.name}`, l.cents);
    add(`Working capital: ${l.name}, prior month end`, l.prior_cents);
    if (l.prior_cents !== null) add(`Working capital: ${l.name}, change`, l.cents - l.prior_cents);
  }
  for (const l of cash.prior_only) add(`Prior month end only: ${l.name}`, l.cents);
  add("Current assets", cash.current_assets_cents);
  add("Current assets, prior month end", cash.prior_current_assets_cents);
  if (cash.current_assets_cents !== null && cash.prior_current_assets_cents !== null)
    add("Change in current assets", cash.current_assets_cents - cash.prior_current_assets_cents);
  if (cash.current_liabilities_cents !== null && cash.prior_current_liabilities_cents !== null)
    add("Change in current liabilities", cash.current_liabilities_cents - cash.prior_current_liabilities_cents);
  add("Current liabilities", cash.current_liabilities_cents);
  add("Current liabilities, prior month end", cash.prior_current_liabilities_cents);
  add("Working capital", cash.working_capital_cents);
  add("Working capital, prior month end", cash.prior_working_capital_cents);
  add("Change in working capital", cash.change_in_working_capital_cents);
  add("Open items total", args.openItemsCents);

  if (args.combined) {
    const c = args.combined;
    const each = (label: string, a: CombinedPrintRow["amounts"]) => {
      if (!a) return;
      a.by_entity.forEach((v, i) => add(`${c.entities[i].short_name}: ${label}`, v));
      add(`Eliminations: ${label}`, a.eliminations_cents);
      add(`Combined: ${label}`, a.combined_cents);
      add(`Combined: ${label}, year to date`, a.combined_ytd_cents);
    };
    for (const row of [...combinedPnlRows(c), ...combinedBalanceSheetRows(c)]) each(row.label, row.amounts);
    if (c.balance_sheet.has_data) each("balance sheet difference", c.balance_sheet.difference);
  }
  return out;
}

// ---------------------------------------------------------------- package wording

/** "December 21, 2026". The date style of the package, on screen and in the PDF. */
export function longDate(iso: ISODate): string {
  const [month, year] = periodLabel(iso.slice(0, 7), { long: true }).split(" ");
  return `${month} ${Number(iso.slice(8, 10))}, ${year}`;
}

/** "November 30, 2026": the balance sheet date of a month. */
export function monthEndLabel(period: Period): string {
  return longDate(`${period}-${String(daysInMonth(period)).padStart(2, "0")}`);
}

/** "Slow-Tide_Financial-Package_2026-11.pdf". The same name is shown in the preview and attached to the email. */
export function packageFileName(shortName: string, period: Period, opts: { combined?: boolean; preliminary?: boolean } = {}): string {
  const slug = shortName
    .trim()
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${slug || "Entity"}_${opts.combined ? "Combined-" : ""}Financial-Package_${period}${opts.preliminary ? "_Preliminary" : ""}.pdf`;
}

export function packageSubject(name: string, period: Period, combined = false): string {
  return `${name} ${combined ? "combined financial package" : "financial package"}: ${periodLabel(period, { long: true })}`;
}

/** The sentence that marks a package as preliminary, in the PDF and in the email. */
export function preliminaryNotice(unreconciledAccounts: number): string {
  return `These figures are preliminary: ${plural(unreconciledAccounts, "account")} ${
    unreconciledAccounts === 1 ? "was" : "were"
  } not yet reconciled to the bank or card statement when this package was prepared, so totals may change.`;
}

/**
 * The email body as it will be sent. A package sent before every account is
 * reconciled always says so: the notice is added unless the CPA already wrote
 * the word "preliminary" into the body. It goes after the second paragraph
 * (greeting, then the sentence about the attachment), or at the end of a
 * shorter body, so it is read before the sign-off.
 */
export function composePackageBody(body: string, unreconciledAccounts: number): string {
  const text = body.trim();
  if (unreconciledAccounts <= 0 || /preliminary/i.test(text)) return text;
  const notice = preliminaryNotice(unreconciledAccounts);
  const paragraphs = text.split(/\n\s*\n/);
  if (paragraphs.length < 3) return text ? `${text}\n\n${notice}` : notice;
  return [...paragraphs.slice(0, 2), notice, ...paragraphs.slice(2)].join("\n\n");
}

// ---------------------------------------------------------------- sections and send checks

export type PackageSectionKey = keyof PackageSections;

/** The sections a package can carry, in print order, with the label of their toggle. */
export const PACKAGE_SECTIONS: { key: PackageSectionKey; label: string; hint: string }[] = [
  { key: "pnl", label: "Profit and Loss", hint: "Month and year to date" },
  { key: "balance_sheet", label: "Balance Sheet", hint: "As of month end, with the balance check" },
  { key: "project_pnl", label: "Project / Tour Profit and Loss", hint: "One column per project tag" },
  { key: "cash_summary", label: "Cash Flow / Working Capital summary", hint: "Cash and working capital against the prior month end" },
  { key: "open_items", label: "Open Items callout", hint: "Count and total of open client questions" },
];

/**
 * Why a draft cannot be sent yet, in the CPA's words. Empty when it can. The
 * builder shows these as the CPA edits and the server checks them again before
 * anything is emailed.
 *
 * A section that is switched on with nothing to print blocks the send: the
 * client should not receive a page that says a report was not uploaded.
 */
export function sendBlockers(args: {
  period: Period;
  to: string[];
  subject: string;
  body: string;
  commentary: string[];
  sections: PackageSections;
  sectionHasData: Record<PackageSectionKey, boolean>;
}): string[] {
  const out: string[] = [];
  if (args.to.length === 0) out.push("Add at least one recipient.");
  if (!args.subject.trim()) out.push("The email needs a subject.");
  if (!args.body.trim()) out.push("The email needs a body.");
  if (args.commentary.filter((b) => b.trim()).length === 0) out.push("Write at least one commentary bullet.");
  const month = periodLabel(args.period, { long: true });
  for (const { key, label } of PACKAGE_SECTIONS) {
    if (args.sections[key] && !args.sectionHasData[key]) {
      out.push(`${label} is switched on but has no data for ${month}. Upload the report or switch the section off.`);
    }
  }
  return out;
}
