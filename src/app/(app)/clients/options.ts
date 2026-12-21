import type { Account, AccountType, Client, Entity, EntityType } from "@/lib/db/types";

/**
 * Labels for the registry's fixed lists. Shared by the server pages and the
 * client forms. Typed as full records, so a new enum value fails the build
 * until it has a label.
 */

export const CLIENT_KIND_LABEL: Record<Client["kind"], string> = {
  touring_artist: "Touring artist",
  business: "Business",
  individual: "Individual",
};

export const ENTITY_TYPE_LABEL: Record<EntityType, string> = {
  operating_llc: "Operating LLC",
  touring_llc: "Touring LLC",
  studio_llc: "Studio LLC",
  foundation: "Foundation",
  individual: "Individual",
  other: "Other",
};

export const SUBSCRIPTION_LABEL: Record<Entity["qbo_subscription"], string> = {
  simple_start: "QBO Simple Start",
  essentials: "QBO Essentials",
  plus: "QBO Plus",
  advanced: "QBO Advanced",
  ledger: "QBO Ledger",
  none: "No QBO company",
};

export const BASIS_LABEL: Record<Entity["accounting_basis"], string> = {
  cash: "Cash",
  accrual: "Accrual",
};

export const ACCOUNT_TYPE_LABEL: Record<AccountType, string> = {
  checking: "Checking",
  savings: "Savings",
  credit_card: "Credit card",
  wallet: "Multi-currency wallet",
  loan: "Loan",
  other: "Other",
};

export const FEED_STATUS_LABEL: Record<Account["feed_status"], string> = {
  ok: "Connected",
  error: "Error",
  disconnected: "Disconnected",
  manual: "Manual upload",
};

export const CURRENCIES = ["USD", "CAD", "GBP", "EUR", "AUD", "NZD", "JPY", "CHF", "SEK", "NOK", "DKK", "MXN"] as const;

export interface Option {
  value: string;
  label: string;
}

export function optionsOf(labels: Record<string, string>): Option[] {
  return Object.entries(labels).map(([value, label]) => ({ value, label }));
}

/** "Day 25" or "Month end" for a statement close day. */
export function closeDayLabel(day: number): string {
  return day >= 31 ? "Month end" : `Day ${day}`;
}

/** Exactly four digits: the only form of an EIN the registry accepts. */
export const EIN_LAST4 = /^\d{4}$/;
/** Exactly four letters or digits: the only form of an account number the registry accepts. */
export const ACCOUNT_LAST4 = /^[0-9A-Za-z]{4}$/;
