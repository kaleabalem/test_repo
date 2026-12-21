import { DEFAULT_POSTING_RULES, withDefaults } from "@/lib/db/defaults";
import type { Account, CoaAccount, Entity, QboTransaction, StandingRule, StatementLine } from "@/lib/db/types";

export const entity: Entity = withDefaults("entities", {
  id: "e1",
  client_id: "c1",
  name: "Test Music LLC",
  short_name: "Test Music",
  posting_rules: { ...DEFAULT_POSTING_RULES },
});

export const account: Account = withDefaults("accounts", {
  id: "a1",
  entity_id: "e1",
  name: "Operating Checking",
  account_mask: "4471",
  qbo_account_name: "Operating Checking (4471)",
});

export const cardAccount: Account = withDefaults("accounts", {
  id: "a2",
  entity_id: "e1",
  name: "Business Card",
  account_mask: "2055",
  account_type: "credit_card",
  qbo_account_name: "Business Card (2055)",
});

const coaRow = (name: string, account_type: string, is_balance_sheet = false): CoaAccount =>
  withDefaults("coa_accounts", { id: `coa-${name}`, entity_id: "e1", name, account_type, is_balance_sheet });

export const coa: CoaAccount[] = [
  coaRow("Touring Income", "Income"),
  coaRow("Airfare", "Expenses"),
  coaRow("Lodging", "Expenses"),
  coaRow("Advertising & Promotion", "Expenses"),
  coaRow("Software & Subscriptions", "Expenses"),
  coaRow("Ground Transportation", "Expenses"),
  coaRow("Label Advances (Recoupable)", "Other Current Liabilities", true),
  coaRow("Operating Checking (4471)", "Bank", true),
  coaRow("Business Card (2055)", "Credit Card", true),
];

let n = 0;
export function line(date: string, dollars: number, description: string, extra: Partial<StatementLine> = {}): StatementLine {
  n += 1;
  return withDefaults("statement_lines", {
    id: `l${n}`,
    account_id: "a1",
    entity_id: "e1",
    period: date.slice(0, 7),
    line_no: n,
    posted_date: date,
    amount_cents: Math.round(dollars * 100),
    description,
    ...extra,
  });
}

export function txn(date: string, dollars: number, memo: string, extra: Partial<QboTransaction> = {}): QboTransaction {
  n += 1;
  return withDefaults("qbo_transactions", {
    id: `t${n}`,
    entity_id: "e1",
    account_id: "a1",
    period: date.slice(0, 7),
    row_ref: `TD-${n}`,
    txn_date: date,
    amount_cents: Math.round(dollars * 100),
    memo,
    category: "Airfare",
    cleared_status: "cleared",
    ...extra,
  });
}

export function rule(pattern: string, target_category: string, extra: Partial<StandingRule> = {}): StandingRule {
  n += 1;
  return withDefaults("standing_rules", {
    id: `r${n}`,
    entity_id: "e1",
    name: pattern,
    pattern,
    target_category,
    bucket: "TEST",
    payee_label: pattern,
    detail_template: "{month}",
    created_by: "test",
    ...extra,
  });
}
