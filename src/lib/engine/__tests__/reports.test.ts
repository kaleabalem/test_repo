import { describe, expect, it } from "vitest";

import { withDefaults } from "@/lib/db/defaults";
import type { Account, AccountPeriod, Entity, HoldItem, OpenQuestion, ReportLine } from "@/lib/db/types";
import { buildDemoDataset } from "@/lib/seed/demo";
import { hasEmDash } from "@/lib/format";

import { checkBullet, figuresOf, rulesCommentary } from "../commentary";
import {
  balanceSheetRows,
  buildBalanceSheet,
  buildCashSummary,
  buildCombined,
  buildPnl,
  buildProjectPnl,
  buildReadiness,
  buildTrend,
  clientOpenItems,
  combinedLines,
  commentaryInputFor,
  composePackageBody,
  longDate,
  monthEndLabel,
  PACKAGE_SECTIONS,
  packageFigures,
  packageFileName,
  packageSubject,
  pnlRows,
  preliminaryNotice,
  sendBlockers,
  workingCapitalRows,
} from "../reports";

const P = "2026-11";
const P1 = "2026-10";
const c = (dollars: number) => Math.round(dollars * 100);

let seq = 0;
function pnl(
  section: string,
  name: string,
  month: number,
  ytd: number | null,
  extra: Partial<ReportLine> = {},
): ReportLine {
  seq += 1;
  return withDefaults("report_lines", {
    id: `rl${seq}`,
    entity_id: "e1",
    period: P,
    report: "pnl",
    section,
    account_name: name,
    amount_cents: c(month),
    ytd_cents: ytd === null ? null : c(ytd),
    sort_order: seq,
    ...extra,
  });
}
function bs(section: string, name: string, amount: number, extra: Partial<ReportLine> = {}): ReportLine {
  seq += 1;
  return withDefaults("report_lines", {
    id: `rl${seq}`,
    entity_id: "e1",
    period: P,
    report: "balance_sheet",
    section,
    account_name: name,
    amount_cents: c(amount),
    sort_order: seq,
    ...extra,
  });
}

const studioPnl = () => [
  pnl("Income", "Studio Rental Income", 10075, 104860),
  pnl("Cost of Goods Sold", "Engineer Fees", 1200, 9600),
  pnl("Expenses", "Rent", 1850, 20350),
  pnl("Expenses", "Utilities", 312.66, 3410.2),
  pnl("Other Income", "Interest Income", 31.18, 338.4),
  pnl("Other Expenses", "Interest Expense", 420.11, 4705.6),
];

describe("buildPnl", () => {
  it("lists the five sections in statement order with accounts and subtotals", () => {
    const p = buildPnl(studioPnl());
    expect(p.sections.map((s) => s.name)).toEqual(["Income", "Cost of Goods Sold", "Expenses", "Other Income", "Other Expenses"]);
    expect(p.sections[2].accounts.map((a) => a.name)).toEqual(["Rent", "Utilities"]);
    expect(p.sections[2].month_cents).toBe(c(2162.66));
    expect(p.sections[2].ytd_cents).toBe(c(23760.2));
    expect(p.has_data).toBe(true);
    expect(p.has_ytd).toBe(true);
  });

  it("computes gross profit, net operating income and net income for the month and year to date", () => {
    const p = buildPnl(studioPnl());
    expect(p.gross_profit).toEqual({ month_cents: c(8875), ytd_cents: c(95260) });
    expect(p.net_operating_income).toEqual({ month_cents: c(6712.34), ytd_cents: c(71499.8) });
    // 6,712.34 + 31.18 - 420.11
    expect(p.net_income).toEqual({ month_cents: c(6323.41), ytd_cents: c(67132.6) });
  });

  it("treats a negative amount as a contra line that lowers its own section", () => {
    const p = buildPnl([pnl("Income", "Sales", 1000, 1000), pnl("Income", "Refunds", -150, -150), pnl("Expenses", "Rent", 400, 400)]);
    expect(p.income.month_cents).toBe(c(850));
    expect(p.net_income.month_cents).toBe(c(450));
  });

  it("shows one account when the same account carries two project tags", () => {
    const p = buildPnl([
      pnl("Expenses", "Lodging", 100, 300, { project: "Fall Tour" }),
      pnl("Expenses", "Lodging", 40, 90, { project: "Spring Tour" }),
    ]);
    expect(p.sections[2].accounts).toEqual([{ name: "Lodging", month_cents: c(140), ytd_cents: c(390) }]);
  });

  it("keeps a line with an unknown section out of every total and reports it", () => {
    const p = buildPnl([pnl("Income", "Sales", 1000, 1000), pnl("Mystery", "Something", 77, 77)]);
    expect(p.net_income.month_cents).toBe(c(1000));
    expect(p.unrecognized).toEqual([{ section: "Mystery", name: "Something", month_cents: c(77) }]);
  });

  it("leaves year to date unknown, never zero, when a line has none", () => {
    const p = buildPnl([pnl("Income", "Sales", 1000, 9000), pnl("Expenses", "Rent", 400, null)]);
    expect(p.has_ytd).toBe(false);
    expect(p.income.ytd_cents).toBe(c(9000));
    expect(p.expenses.ytd_cents).toBeNull();
    expect(p.net_income.ytd_cents).toBeNull();
    expect(p.net_income.month_cents).toBe(c(600));
  });

  it("reports no data instead of a statement of zeros", () => {
    const p = buildPnl([]);
    expect(p.has_data).toBe(false);
    expect(p.sections.every((s) => s.accounts.length === 0)).toBe(true);
  });

  it("prints sections, subtotals and the three profit lines in order", () => {
    const labels = pnlRows(buildPnl(studioPnl())).map((r) => `${r.kind}:${r.label}`);
    expect(labels).toEqual([
      "section:Income",
      "account:Studio Rental Income",
      "subtotal:Total Income",
      "section:Cost of Goods Sold",
      "account:Engineer Fees",
      "subtotal:Total Cost of Goods Sold",
      "total:Gross Profit",
      "section:Expenses",
      "account:Rent",
      "account:Utilities",
      "subtotal:Total Expenses",
      "total:Net Operating Income",
      "section:Other Income",
      "account:Interest Income",
      "subtotal:Total Other Income",
      "section:Other Expenses",
      "account:Interest Expense",
      "subtotal:Total Other Expenses",
      "grand_total:Net Income",
    ]);
  });
});

describe("buildBalanceSheet", () => {
  const balanced = () => [
    bs("Assets", "Studio Checking (3108)", 46468.86),
    bs("Assets", "Studio Equipment", 112400),
    bs("Liabilities", "Equipment Loan Payable", 67180.24),
    bs("Liabilities", "Due to MV Music", 6000, { is_intercompany: true }),
    bs("Equity", "Owner Contributions", 40000),
    bs("Equity", "Retained Earnings", 45688.62),
  ];

  it("subtotals assets, liabilities and equity and checks to zero", () => {
    const b = buildBalanceSheet(balanced());
    expect(b.assets_cents).toBe(c(158868.86));
    expect(b.liabilities_cents).toBe(c(73180.24));
    expect(b.equity_cents).toBe(c(85688.62));
    expect(b.liabilities_and_equity_cents).toBe(c(158868.86));
    expect(b.difference_cents).toBe(0);
    expect(b.balanced).toBe(true);
  });

  it("exposes the exact difference when it does not balance and never adds a balancing line", () => {
    const lines = balanced();
    lines[0] = { ...lines[0], amount_cents: lines[0].amount_cents + 1234 };
    const b = buildBalanceSheet(lines);
    expect(b.balanced).toBe(false);
    expect(b.difference_cents).toBe(1234);
    const printed = b.sections.flatMap((s) => s.accounts.map((a) => a.name));
    expect(printed).toEqual(lines.map((l) => l.account_name));
    expect(balanceSheetRows(b).filter((r) => r.kind === "account")).toHaveLength(lines.length);
    expect(b.assets_cents - b.liabilities_and_equity_cents).toBe(1234);
  });

  it("a negative difference is reported with its sign", () => {
    const lines = balanced();
    lines[4] = { ...lines[4], amount_cents: lines[4].amount_cents + 50 };
    expect(buildBalanceSheet(lines).difference_cents).toBe(-50);
  });

  it("reports no data when there is no balance sheet", () => {
    const b = buildBalanceSheet(studioPnl());
    expect(b.has_data).toBe(false);
  });
});

describe("buildProjectPnl", () => {
  const lines = () => [
    pnl("Income", "Touring Income", 214810, 0, { project: "Fall Tour" }),
    pnl("Income", "Touring Income", 9000, 0, { project: "Festival Run" }),
    pnl("Cost of Goods Sold", "Crew & Musicians", 45730, 0, { project: "Fall Tour" }),
    pnl("Expenses", "Lodging", 12840, 0, { project: "Fall Tour" }),
    pnl("Expenses", "Lodging", 1100, 0, { project: "Festival Run" }),
    pnl("Expenses", "Insurance", 1850, 0),
  ];

  it("gives one column per project tag for the lines that carry one", () => {
    const p = buildProjectPnl(lines());
    expect(p.has_data).toBe(true);
    expect(p.projects).toEqual(["Fall Tour", "Festival Run"]);
    expect(p.sections[0].by_project).toEqual([c(214810), c(9000)]);
    expect(p.gross_profit.by_project).toEqual([c(169080), c(9000)]);
    expect(p.net_income.by_project).toEqual([c(156240), c(7900)]);
    expect(p.net_income.total_cents).toBe(c(164140));
  });

  it("leaves untagged lines out and says how much they carry", () => {
    const p = buildProjectPnl(lines());
    expect(p.sections[2].accounts.map((a) => a.name)).toEqual(["Lodging"]);
    expect(p.untagged).toEqual({ lines: 1, net_income_cents: c(-1850) });
    // Project columns plus the untagged lines equal the entity P&L.
    expect(p.net_income.total_cents + p.untagged.net_income_cents).toBe(buildPnl(lines()).net_income.month_cents);
  });

  it("has no data when nothing is tagged", () => {
    expect(buildProjectPnl(studioPnl()).has_data).toBe(false);
  });
});

describe("buildCashSummary", () => {
  const coa = [
    { name: "Operating Checking (4471)", account_type: "Bank" },
    { name: "Reserve Savings (9902)", account_type: "Bank" },
    { name: "Due from MV Touring", account_type: "Other Current Assets" },
    { name: "Studio Equipment", account_type: "Fixed Assets" },
    { name: "Meridian Business Card (2055)", account_type: "Credit Card" },
    { name: "Label Advances (Recoupable)", account_type: "Other Current Liabilities" },
    { name: "Equipment Loan Payable", account_type: "Long Term Liabilities" },
  ];
  const sheet = (period: string, checking: number, card: number) => [
    bs("Assets", "Operating Checking (4471)", checking, { period }),
    bs("Assets", "Reserve Savings (9902)", 250000, { period }),
    bs("Assets", "Due from MV Touring", 15000, { period }),
    bs("Assets", "Studio Equipment", 112400, { period }),
    bs("Liabilities", "Meridian Business Card (2055)", card, { period }),
    bs("Liabilities", "Label Advances (Recoupable)", 40000, { period }),
    bs("Liabilities", "Equipment Loan Payable", 67180.24, { period }),
    bs("Equity", "Owner Contributions", 1, { period }),
  ];

  it("totals the bank accounts and compares them with the prior month end", () => {
    const s = buildCashSummary(sheet(P, 190000, 3000), sheet(P1, 170000, 5000), coa);
    expect(s.cash_accounts.map((a) => a.name)).toEqual(["Operating Checking (4471)", "Reserve Savings (9902)"]);
    expect(s.cash_cents).toBe(c(440000));
    expect(s.prior_cash_cents).toBe(c(420000));
    expect(s.change_in_cash_cents).toBe(c(20000));
    expect(s.cash_accounts[0].prior_cents).toBe(c(170000));
  });

  it("working capital is current assets less current liabilities, by QBO account type", () => {
    const s = buildCashSummary(sheet(P, 190000, 3000), sheet(P1, 170000, 5000), coa);
    // Fixed assets and the long term loan are left out.
    expect(s.current_assets_cents).toBe(c(455000));
    expect(s.current_liabilities_cents).toBe(c(43000));
    expect(s.working_capital_cents).toBe(c(412000));
    expect(s.prior_working_capital_cents).toBe(c(390000));
    expect(s.change_in_working_capital_cents).toBe(c(22000));
    expect(s.classified_by_name).toEqual([]);
  });

  it("falls back to the account name and lists every line classified that way", () => {
    const s = buildCashSummary(sheet(P, 190000, 3000), [], []);
    expect(s.cash_cents).toBe(c(440000));
    expect(s.current_assets_cents).toBe(c(455000));
    expect(s.current_liabilities_cents).toBe(c(43000));
    expect(s.classified_by_name).toHaveLength(7);
    expect(s.has_prior).toBe(false);
    expect(s.prior_cash_cents).toBeNull();
    expect(s.change_in_cash_cents).toBeNull();
  });

  it("returns nulls, not zeros, when there is no balance sheet", () => {
    const s = buildCashSummary([], [], coa);
    expect(s.has_data).toBe(false);
    expect(s.cash_cents).toBeNull();
    expect(s.working_capital_cents).toBeNull();
    expect(workingCapitalRows(s)).toEqual([]);
  });

  it("pairs each working capital line with its balance at the prior month end", () => {
    const s = buildCashSummary(sheet(P, 190000, 3000), sheet(P1, 170000, 5000), coa);
    expect(s.other_current_assets).toEqual([{ name: "Due from MV Touring", cents: c(15000), prior_cents: c(15000) }]);
    expect(s.current_liability_lines).toEqual([
      { name: "Meridian Business Card (2055)", cents: c(3000), prior_cents: c(5000) },
      { name: "Label Advances (Recoupable)", cents: c(40000), prior_cents: c(40000) },
    ]);
    expect(s.prior_only).toEqual([]);
  });

  it("prints working capital line by line and every subtotal is the sum of its lines", () => {
    const s = buildCashSummary(sheet(P, 190000, 3000), sheet(P1, 170000, 5000), coa);
    const rows = workingCapitalRows(s);
    expect(rows.map((r) => [r.kind, r.label])).toEqual([
      ["account", "Cash in bank"],
      ["account", "Due from MV Touring"],
      ["subtotal", "Current assets"],
      ["account", "Meridian Business Card (2055)"],
      ["account", "Label Advances (Recoupable)"],
      ["subtotal", "Less: current liabilities"],
      ["total", "Working capital"],
    ]);
    const at = (label: string) => rows.find((r) => r.label === label)!;
    for (const col of ["cents", "prior_cents"] as const) {
      expect(at("Cash in bank")[col]! + at("Due from MV Touring")[col]!).toBe(at("Current assets")[col]);
      expect(at("Meridian Business Card (2055)")[col]! + at("Label Advances (Recoupable)")[col]!).toBe(at("Less: current liabilities")[col]);
      expect(at("Current assets")[col]! - at("Less: current liabilities")[col]!).toBe(at("Working capital")[col]);
    }
  });

  it("leaves a prior balance unknown, never zero, for a line that is new this month, and names a line that dropped off", () => {
    const current = [...sheet(P, 190000, 3000), bs("Assets", "Accounts Receivable", 8000)];
    const prior = [...sheet(P1, 170000, 5000), bs("Liabilities", "Accounts Payable", 1200, { period: P1 })];
    const s = buildCashSummary(current, prior, [...coa, { name: "Accounts Receivable", account_type: "Accounts Receivable (A/R)" }]);
    expect(s.other_current_assets.find((l) => l.name === "Accounts Receivable")).toEqual({
      name: "Accounts Receivable",
      cents: c(8000),
      prior_cents: null,
    });
    // Accounts Payable is in the prior liabilities total, so it is named instead of silently dropped.
    expect(s.prior_only).toEqual([{ name: "Accounts Payable", cents: c(1200) }]);
    expect(s.prior_current_liabilities_cents).toBe(c(46200));
  });

  it("has no prior balances at all when there is no prior balance sheet", () => {
    const s = buildCashSummary(sheet(P, 190000, 3000), [], coa);
    expect(s.current_liability_lines.every((l) => l.prior_cents === null)).toBe(true);
    expect(s.prior_only).toEqual([]);
  });
});

const entity = (id: string, short: string, extra: Partial<Entity> = {}): Entity =>
  withDefaults("entities", { id, client_id: "c1", name: `${short} LLC`, short_name: short, ...extra });

describe("buildCombined", () => {
  const music = entity("m", "MV Music");
  const studio = entity("s", "Slow Tide");
  const foundation = entity("f", "Foundation", { is_excluded: true });
  const reports = () => [
    {
      entity: music,
      lines: [
        pnl("Income", "Royalty Income", 15630, 171400, { entity_id: "m" }),
        pnl("Income", "Management Fee Income", 500, 5500, { entity_id: "m", is_intercompany: true }),
        pnl("Expenses", "Rent", 3200, 35200, { entity_id: "m" }),
        bs("Assets", "Operating Checking (4471)", 190000, { entity_id: "m" }),
        bs("Assets", "Due from Slow Tide", 6000, { entity_id: "m", is_intercompany: true }),
        bs("Equity", "Retained Earnings", 196000, { entity_id: "m" }),
      ],
    },
    {
      entity: studio,
      lines: [
        pnl("Income", "Studio Rental Income", 10075, 104860, { entity_id: "s" }),
        pnl("Expenses", "Rent", 1850, 20350, { entity_id: "s" }),
        pnl("Expenses", "Management Fees", 500, 5500, { entity_id: "s", is_intercompany: true }),
        bs("Assets", "Studio Checking (3108)", 46000, { entity_id: "s" }),
        bs("Liabilities", "Due to MV Music", 6000, { entity_id: "s", is_intercompany: true }),
        bs("Equity", "Retained Earnings", 40000, { entity_id: "s" }),
      ],
    },
    {
      entity: foundation,
      lines: [pnl("Income", "Donations", 99999, 99999, { entity_id: "f" }), bs("Assets", "Foundation Checking", 500000, { entity_id: "f" })],
    },
  ];

  it("keeps a column per included entity and never includes an excluded one", () => {
    const v = buildCombined(reports());
    expect(v.entities.map((e) => e.short_name)).toEqual(["MV Music", "Slow Tide"]);
    expect(v.excluded).toEqual(["Foundation LLC"]);
    const names = v.pnl.sections.flatMap((s) => s.rows.map((r) => r.name));
    expect(names).not.toContain("Donations");
    expect(v.balance_sheet.sections[0].rows.map((r) => r.name)).not.toContain("Foundation Checking");
  });

  it("removes intercompany lines in the Eliminations column and nowhere else", () => {
    const v = buildCombined(reports());
    const income = v.pnl.sections[0];
    const fee = income.rows.find((r) => r.name === "Management Fee Income")!;
    expect(fee.by_entity).toEqual([c(500), 0]);
    expect(fee.eliminations_cents).toBe(c(-500));
    expect(fee.combined_cents).toBe(0);
    const royalty = income.rows.find((r) => r.name === "Royalty Income")!;
    expect(royalty.eliminations_cents).toBe(0);
    expect(royalty.combined_cents).toBe(c(15630));
    // The entity columns still show each entity's own statement, untouched.
    expect(income.by_entity).toEqual([c(16130), c(10075)]);
    expect(income.eliminations_cents).toBe(c(-500));
    expect(income.combined_cents).toBe(c(25705));
  });

  it("adds shared account names across entities and totals each column", () => {
    const v = buildCombined(reports());
    const rent = v.pnl.sections[2].rows.find((r) => r.name === "Rent")!;
    expect(rent.by_entity).toEqual([c(3200), c(1850)]);
    expect(rent.combined_cents).toBe(c(5050));
    expect(rent.combined_ytd_cents).toBe(c(55550));
    expect(v.pnl.net_income.by_entity).toEqual([c(12930), c(7725)]);
    // The intercompany income and expense cancel, so combined net income is unchanged by them.
    expect(v.pnl.net_income.eliminations_cents).toBe(0);
    expect(v.pnl.net_income.combined_cents).toBe(c(20655));
    expect(v.pnl.net_income.combined_ytd_cents).toBe(c(171400 + 104860 - 35200 - 20350));
  });

  it("eliminates matching intercompany balances and stays in balance", () => {
    const v = buildCombined(reports());
    const [assets, liabilities] = v.balance_sheet.sections;
    expect(assets.eliminations_cents).toBe(c(-6000));
    expect(liabilities.eliminations_cents).toBe(c(-6000));
    expect(assets.combined_cents).toBe(c(236000));
    expect(liabilities.combined_cents).toBe(0);
    expect(v.balance_sheet.difference.by_entity).toEqual([0, 0]);
    expect(v.balance_sheet.eliminations_difference_cents).toBe(0);
    expect(v.balance_sheet.balanced).toBe(true);
    expect(v.eliminated.map((e) => `${e.entity}:${e.name}`)).toEqual([
      "MV Music:Management Fee Income",
      "MV Music:Due from Slow Tide",
      "Slow Tide:Management Fees",
      "Slow Tide:Due to MV Music",
    ]);
  });

  it("shows the exact difference when the intercompany balances do not offset", () => {
    const r = reports();
    r[1].lines = r[1].lines.map((l) => (l.account_name === "Due to MV Music" ? { ...l, is_intercompany: false } : l));
    const v = buildCombined(r);
    expect(v.balance_sheet.eliminations_difference_cents).toBe(c(-6000));
    expect(v.balance_sheet.difference.combined_cents).toBe(c(-6000));
    expect(v.balance_sheet.balanced).toBe(false);
    // Each entity still balances on its own: the gap is in the pairing, and nothing is added to hide it.
    expect(v.balance_sheet.difference.by_entity).toEqual([0, 0]);
  });

  it("combinedLines feeds the single-column builders the same totals as the Combined column", () => {
    const v = buildCombined(reports());
    const lines = combinedLines(reports());
    expect(lines.some((l) => l.is_intercompany || l.entity_id === "f")).toBe(false);
    expect(buildPnl(lines).net_income.month_cents).toBe(v.pnl.net_income.combined_cents);
    expect(buildBalanceSheet(lines).assets_cents).toBe(v.balance_sheet.sections[0].combined_cents);
    expect(buildBalanceSheet(lines).difference_cents).toBe(v.balance_sheet.difference.combined_cents);
  });

  it("names an included entity whose reports are missing", () => {
    const r = reports();
    r[1].lines = r[1].lines.filter((l) => l.report === "pnl");
    const v = buildCombined(r);
    expect(v.missing_balance_sheet).toEqual(["Slow Tide"]);
    expect(v.missing_pnl).toEqual([]);
  });
});

describe("commentaryInputFor", () => {
  const prior = () => [
    pnl("Income", "Studio Rental Income", 9240, 94785, { period: P1 }),
    pnl("Cost of Goods Sold", "Engineer Fees", 900, 8400, { period: P1 }),
    pnl("Expenses", "Rent", 1850, 18500, { period: P1 }),
    pnl("Other Expenses", "Interest Expense", 420.11, 4285.49, { period: P1 }),
  ];
  const sheet = (period: string, cash: number) => [
    bs("Assets", "Studio Checking (3108)", cash, { period }),
    bs("Equity", "Retained Earnings", cash, { period }),
  ];
  const build = () => {
    const cash = buildCashSummary(sheet(P, 46468.86), sheet(P1, 44358.22), [{ name: "Studio Checking (3108)", account_type: "Bank" }]);
    return commentaryInputFor({
      entityName: "Slow Tide Studio LLC",
      period: P,
      pnl: buildPnl(studioPnl()),
      priorPnl: buildPnl(prior()),
      cash,
      openClientQuestions: 2,
      unreconciledAccounts: 1,
      unclassifiedCents: c(189),
      notes: ["Cash basis."],
    });
  };

  it("takes income, costs, net income, year to date and cash from the statements", () => {
    const input = build();
    expect(input.income_cents).toBe(c(10075));
    expect(input.prior_income_cents).toBe(c(9240));
    // Cost of goods sold plus expenses: 1,200.00 + 2,162.66
    expect(input.expenses_cents).toBe(c(3362.66));
    expect(input.prior_expenses_cents).toBe(c(2750));
    expect(input.net_income_cents).toBe(c(6323.41));
    expect(input.prior_net_income_cents).toBe(c(6069.89));
    expect(input.ytd_income_cents).toBe(c(104860));
    expect(input.ytd_net_income_cents).toBe(c(67132.6));
    expect(input.cash_cents).toBe(c(46468.86));
    expect(input.prior_cash_cents).toBe(c(44358.22));
    expect(input.open_client_questions).toBe(2);
    expect(input.unreconciled_accounts).toBe(1);
    expect(input.unclassified_cents).toBe(c(189));
    expect(input.notes).toEqual(["Cash basis."]);
  });

  it("ranks the largest expenses and income, with last month's figure beside each expense", () => {
    const input = build();
    expect(input.top_expenses).toEqual([
      { name: "Rent", cents: c(1850), prior_cents: c(1850) },
      { name: "Engineer Fees", cents: c(1200), prior_cents: c(900) },
      { name: "Interest Expense", cents: c(420.11), prior_cents: c(420.11) },
      // On this month's P&L only: no activity last month.
      { name: "Utilities", cents: c(312.66), prior_cents: 0 },
    ]);
    expect(input.top_income).toEqual([
      { name: "Studio Rental Income", cents: c(10075) },
      { name: "Interest Income", cents: c(31.18) },
    ]);
  });

  it("offers no comparison when there is no prior month", () => {
    const input = commentaryInputFor({
      entityName: "Slow Tide Studio LLC",
      period: P,
      pnl: buildPnl(studioPnl()),
      priorPnl: buildPnl([]),
      cash: null,
      openClientQuestions: 0,
      unreconciledAccounts: 0,
      unclassifiedCents: 0,
    });
    expect(input.prior_income_cents).toBeNull();
    expect(input.prior_net_income_cents).toBeNull();
    expect(input.cash_cents).toBeNull();
    expect(input.top_expenses.every((e) => e.prior_cents === null)).toBe(true);
  });

  it("feeds a rules commentary whose every figure verifies, with no em dash", () => {
    const input = build();
    const bullets = rulesCommentary(input);
    expect(bullets.length).toBeGreaterThanOrEqual(3);
    expect(bullets.length).toBeLessThanOrEqual(5);
    for (const b of bullets) {
      expect(checkBullet(b, figuresOf(input)).unverified).toEqual([]);
      expect(hasEmDash(b)).toBe(false);
    }
  });

  it("packageFigures accepts a statement line and still flags a number that is nowhere in the package", () => {
    const input = build();
    const lines = [...studioPnl(), ...sheet(P, 46468.86)];
    const figures = packageFigures({
      commentary: input,
      pnl: buildPnl(lines),
      balanceSheet: buildBalanceSheet(lines),
      projectPnl: buildProjectPnl(lines),
      cash: buildCashSummary(lines, sheet(P1, 44358.22), []),
      openItemsCents: c(1250),
    });
    // Utilities is one of the top expenses, so the commentary figures already carry it.
    expect(checkBullet("Utilities were $312.66 this month.", figuresOf(input)).ok).toBe(true);
    // Year to date rent is printed on the P&L but is not one of the commentary's own figures.
    expect(checkBullet("Year to date rent is $20,350.00.", figuresOf(input)).ok).toBe(false);
    expect(checkBullet("Year to date rent is $20,350.00.", figures).ok).toBe(true);
    expect(checkBullet("Open items total $1,250.00.", figures).ok).toBe(true);
    expect(checkBullet("We expect $9,999.00 next month.", figures).unverified).toEqual(["$9,999.00"]);
  });

  it("packageFigures accepts the movement in a working capital line, which the summary prints", () => {
    const input = build();
    const current = [...studioPnl(), ...sheet(P, 46468.86), bs("Assets", "Accounts Receivable", 38400)];
    const prior = [...sheet(P1, 44358.22), bs("Assets", "Accounts Receivable", 42450, { period: P1 })];
    const figures = packageFigures({
      commentary: input,
      pnl: buildPnl(current),
      balanceSheet: buildBalanceSheet(current),
      projectPnl: buildProjectPnl(current),
      cash: buildCashSummary(current, prior, []),
      openItemsCents: 0,
    });
    expect(checkBullet("Receivables are $38,400.00, down $4,050.00 from $42,450.00.", figures).ok).toBe(true);
    expect(checkBullet("Receivables are down $4,051.00.", figures).ok).toBe(false);
  });
});

describe("buildTrend", () => {
  it("gives income and costs for each month with a P&L, oldest first", () => {
    const lines = [
      ...studioPnl(),
      pnl("Income", "Studio Rental Income", 9240, 94785, { period: P1 }),
      pnl("Expenses", "Rent", 1850, 18500, { period: P1 }),
      pnl("Income", "Studio Rental Income", 5000, 5000, { period: "2026-12" }),
    ];
    expect(buildTrend(lines, P)).toEqual([
      { period: P1, income_cents: c(9240), costs_cents: c(1850), net_income_cents: c(7390) },
      { period: P, income_cents: c(10075), costs_cents: c(3362.66), net_income_cents: c(6323.41) },
    ]);
  });
});

describe("buildReadiness", () => {
  const account = (id: string, extra: Partial<Account> = {}): Account =>
    withDefaults("accounts", { id, entity_id: "e1", name: `Account ${id}`, account_mask: `000${id}`.slice(-4), ...extra });
  const ap = (accountId: string, extra: Partial<AccountPeriod> = {}): AccountPeriod =>
    withDefaults("account_periods", { id: `ap-${accountId}`, account_id: accountId, entity_id: "e1", period: P, ...extra });
  const question = (no: number, extra: Partial<OpenQuestion> = {}): OpenQuestion =>
    withDefaults("open_questions", {
      id: `q${no}`,
      client_id: "c1",
      entity_id: "e1",
      audience: "client",
      question_no: no,
      question_text: "What was this for?",
      created_by: "CPA",
      ...extra,
    });
  const hold = (id: string, extra: Partial<HoldItem> = {}): HoldItem =>
    withDefaults("hold_items", {
      id,
      entity_id: "e1",
      account_id: "1",
      period: P,
      txn_date: `${P}-12`,
      amount_cents: c(-189),
      bank_description: "SQ COFFEE",
      ...extra,
    });

  it("counts reconciled accounts, open client questions and unclassified dollars", () => {
    const r = buildReadiness({
      period: P,
      accounts: [account("1"), account("2"), account("3", { is_excluded: true }), account("4", { is_active: false })],
      accountPeriods: [ap("1", { recon_status: "verified", unexplained_cents: 0 }), ap("2", { recon_status: "in_progress" })],
      questions: [
        question(1, { status: "open", amount_cents: c(-3300) }),
        question(2, { status: "draft", amount_cents: c(500) }),
        question(3, { status: "answered", amount_cents: c(999) }),
        question(4, { audience: "internal", status: "open", amount_cents: c(4500) }),
        question(5, { status: "open", period: "2026-12", amount_cents: c(1) }),
      ],
      holds: [
        hold("h1", { suggested_category: "Unclassified / Hold" }),
        hold("h2", { suggested_category: "Meals" }),
        hold("h3", { suggested_category: "Unclassified / Hold", status: "posted", decided_category: "Meals" }),
        hold("h4", { suggested_category: null, amount_cents: c(1250), status: "client_question" }),
      ],
      reportLines: [{ report: "pnl", period: P }],
    });
    expect(r.accounts_total).toBe(2);
    expect(r.accounts_reconciled).toBe(1);
    expect(r.unreconciled).toEqual(["Account 2 ...0002"]);
    expect(r.open_questions).toBe(2);
    expect(r.open_questions_sent).toBe(1);
    expect(r.open_questions_draft).toBe(1);
    expect(r.open_questions_cents).toBe(c(3800));
    expect(r.open_questions_sent_cents).toBe(c(3300));
    expect(r.unclassified_count).toBe(2);
    expect(r.unclassified_cents).toBe(c(1439));
    expect(r.has_pnl).toBe(true);
    expect(r.has_balance_sheet).toBe(false);
  });

  it("an account with no row for the month is not reconciled", () => {
    const r = buildReadiness({ period: P, accounts: [account("1")], accountPeriods: [], questions: [], holds: [], reportLines: [] });
    expect(r.accounts_reconciled).toBe(0);
    expect(r.unreconciled).toHaveLength(1);
  });

  const readinessOf = (questions: OpenQuestion[]) =>
    buildReadiness({ period: P, accounts: [], accountPeriods: [], questions, holds: [], reportLines: [] });

  it("the client callout counts only questions already sent to the client", () => {
    const items = clientOpenItems(
      readinessOf([
        question(1, { status: "open", amount_cents: c(-3300) }),
        question(2, { status: "open", amount_cents: c(120.5) }),
        question(3, { status: "draft", amount_cents: c(500) }),
        question(4, { status: "draft", amount_cents: c(-41267) }),
        question(5, { status: "answered", amount_cents: c(999) }),
        question(6, { status: "closed", amount_cents: c(1) }),
        question(7, { status: "superseded", amount_cents: c(2) }),
        question(8, { audience: "internal", status: "open", amount_cents: c(4500) }),
      ]),
    );
    expect(items.count).toBe(2);
    expect(items.total_cents).toBe(c(3420.5));
    // Drafts are reported apart, for the builder note. They add nothing to the count or the dollars.
    expect(items.drafted).toBe(2);
  });

  it("a package with only drafted questions tells the client nothing is waiting", () => {
    const items = clientOpenItems(readinessOf([question(1, { status: "draft", amount_cents: c(412.67) })]));
    expect(items).toEqual({ count: 0, total_cents: 0, drafted: 1 });
  });

  it("a sent question with no amount is counted and adds no dollars", () => {
    const items = clientOpenItems(readinessOf([question(1, { status: "open", amount_cents: null })]));
    expect(items).toEqual({ count: 1, total_cents: 0, drafted: 0 });
  });
});

describe("package wording", () => {
  it("names the attachment and the subject", () => {
    expect(packageFileName("Slow Tide", P)).toBe("Slow-Tide_Financial-Package_2026-11.pdf");
    expect(packageFileName("Marlowe Vance", P, { combined: true, preliminary: true })).toBe(
      "Marlowe-Vance_Combined-Financial-Package_2026-11_Preliminary.pdf",
    );
    expect(packageSubject("Slow Tide Studio LLC", P)).toBe("Slow Tide Studio LLC financial package: November 2026");
  });

  it("says preliminary in the email body when accounts are not reconciled, once", () => {
    const body = "Hi Marlowe,\n\nAttached is the package.\n\nThank you,\nZEMA Finance";
    expect(composePackageBody(body, 0)).toBe(body);
    const sent = composePackageBody(body, 2);
    expect(sent).toContain(preliminaryNotice(2));
    expect(sent.indexOf("preliminary")).toBeLessThan(sent.indexOf("Thank you"));
    expect(composePackageBody(sent, 2)).toBe(sent);
    expect(hasEmDash(sent)).toBe(false);
    expect(preliminaryNotice(1)).toContain("1 account was not yet reconciled");
  });

  it("writes dates the way the cover prints them", () => {
    expect(longDate("2026-12-21")).toBe("December 21, 2026");
    expect(monthEndLabel("2026-11")).toBe("November 30, 2026");
    expect(monthEndLabel("2028-02")).toBe("February 29, 2028");
  });
});

describe("sendBlockers", () => {
  const all = { pnl: true, balance_sheet: true, project_pnl: true, cash_summary: true, open_items: true };
  const ready = {
    period: P,
    to: ["client@example.com"],
    subject: "Slow Tide Studio LLC financial package: November 2026",
    body: "Attached is the package.",
    commentary: ["Net income was $6,486.14."],
    sections: { pnl: true, balance_sheet: true, project_pnl: false, cash_summary: true, open_items: true },
    sectionHasData: all,
  };

  it("lets a complete package through", () => {
    expect(sendBlockers(ready)).toEqual([]);
  });

  it("needs a recipient, a subject, a body and at least one bullet", () => {
    const blockers = sendBlockers({ ...ready, to: [], subject: "  ", body: "", commentary: [] });
    expect(blockers).toHaveLength(4);
    expect(blockers[0]).toMatch(/recipient/);
    expect(blockers[3]).toMatch(/commentary/);
  });

  it("stops a section that is switched on with nothing to print, and only that one", () => {
    const blockers = sendBlockers({ ...ready, sectionHasData: { ...all, balance_sheet: false, project_pnl: false } });
    // The project section has no data either, but it is switched off.
    expect(blockers).toHaveLength(1);
    expect(blockers[0]).toContain("Balance Sheet is switched on but has no data for November 2026");
    expect(hasEmDash(blockers[0])).toBe(false);
  });

  it("lists one toggle for each of the five sections", () => {
    expect(PACKAGE_SECTIONS.map((x) => x.key)).toEqual(["pnl", "balance_sheet", "project_pnl", "cash_summary", "open_items"]);
  });
});

describe("seeded demo reports", () => {
  const d = buildDemoDataset();
  const period = d.close_periods
    .map((x) => x.period)
    .sort()
    .at(-1)!;
  const linesOf = (entityId: string, p = period) => d.report_lines.filter((l) => l.entity_id === entityId && l.period === p);
  const byName = (name: string) => d.entities.find((e) => e.name === name)!;

  it("every seeded balance sheet balances and no P&L line is left out", () => {
    for (const e of d.entities) {
      const lines = linesOf(e.id);
      if (lines.length === 0) continue;
      const sheet = buildBalanceSheet(lines);
      expect(sheet.difference_cents, e.name).toBe(0);
      expect(sheet.unrecognized, e.name).toEqual([]);
      expect(buildPnl(lines).unrecognized, e.name).toEqual([]);
    }
  });

  it("Slow Tide Studio: net income is income less the four expense lines", () => {
    const p = buildPnl(linesOf(byName("Slow Tide Studio LLC").id));
    expect(p.income.month_cents).toBe(c(10075));
    expect(p.expenses.month_cents).toBe(c(3588.86));
    expect(p.net_income.month_cents).toBe(c(6486.14));
  });

  it("Slow Tide Studio: cash is the checking account, by the chart of accounts", () => {
    const e = byName("Slow Tide Studio LLC");
    const prior = d.report_lines.filter((l) => l.entity_id === e.id && l.period < period);
    const s = buildCashSummary(
      linesOf(e.id),
      prior,
      d.coa_accounts.filter((a) => a.entity_id === e.id),
    );
    expect(s.cash_accounts.map((a) => a.name)).toEqual(["Studio Checking (3108)"]);
    expect(s.classified_by_name).toEqual([]);
    // Equipment and the equipment loan are not working capital.
    expect(s.current_assets.map((a) => a.name)).toEqual(["Studio Checking (3108)"]);
    expect(s.current_liabilities.map((a) => a.name)).toEqual(["Due to MV Music"]);
  });

  it("the Combined View for a three entity client eliminates the intercompany balances and still balances", () => {
    const client = d.clients.find((x) => x.name === "Marlowe Vance")!;
    const reports = d.entities.filter((e) => e.client_id === client.id).map((e) => ({ entity: e, lines: linesOf(e.id) }));
    const v = buildCombined(reports);
    expect(v.entities).toHaveLength(3);
    expect(v.excluded).toEqual(["Vance Family Foundation"]);
    const [assets, liabilities] = v.balance_sheet.sections;
    expect(assets.eliminations_cents).toBe(c(-21000));
    expect(liabilities.eliminations_cents).toBe(c(-21000));
    expect(v.balance_sheet.difference.combined_cents).toBe(0);
    expect(v.balance_sheet.balanced).toBe(true);
    const net = reports.filter((r) => !r.entity.is_excluded).map((r) => buildPnl(r.lines).net_income.month_cents);
    expect(v.pnl.net_income.by_entity).toEqual(net);
    expect(v.pnl.net_income.combined_cents).toBe(net.reduce((s, x) => s + x, 0));
  });
});
