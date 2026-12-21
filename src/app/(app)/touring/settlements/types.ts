import type { CertificateStatus, Deduction, ID, ISODate, ShowSettlement } from "@/lib/db/types";

/** A bank deposit offered for a settlement, with the statement line it comes from. */
export interface DepositChoice {
  line_id: ID;
  account_name: string;
  account_mask: string;
  posted_date: ISODate;
  line_no: number;
  description: string;
  amount_cents: number;
  /** Deposit minus net per settlement. */
  variance_cents: number;
  days_after_show: number;
  exact: boolean;
}

/** One settlement with every source it cites, ready to render. */
export interface SettlementView {
  id: ID;
  entity_id: ID;
  show_date: ISODate;
  venue: string;
  city: string;
  region: string;
  promoter: string | null;
  currency: string;
  gross_guarantee_cents: number;
  overage_cents: number;
  deductions: Deduction[];
  total_deductions_cents: number;
  net_per_settlement_cents: number;
  matched_deposit_cents: number | null;
  variance_cents: number | null;
  status: ShowSettlement["status"];
  notes: string | null;
  expected_account_id: ID | null;
  /** The settlement document the figures were read from, when one is on file. */
  document: { id: ID; file_name: string } | null;
  /** The matched statement line: account (masked), date, line number and bank text. */
  deposit: {
    account_name: string;
    account_mask: string;
    posted_date: ISODate;
    line_no: number;
    description: string;
    amount_cents: number;
  } | null;
  /** Withholding ledger entries linked to this settlement. */
  ledger: { id: ID; jurisdiction: string; form: string; withheld_cents: number; certificate_status: CertificateStatus }[];
  /** Deposit candidates, only for a settlement that is waiting for its deposit. */
  candidates: DepositChoice[];
  /** The window the candidates were searched in. */
  search_from: ISODate;
  search_to: ISODate;
}

export interface EntityOption {
  id: ID;
  /** Entity name, with the client code when several clients are in scope. */
  label: string;
  accounts: { id: ID; label: string }[];
}
