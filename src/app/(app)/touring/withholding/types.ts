import type { CertificateStatus, ID, ISODate } from "@/lib/db/types";

export interface WithholdingView {
  id: ID;
  entity_id: ID;
  jurisdiction: string;
  form: string;
  tax_year: number;
  show_date: ISODate | null;
  payer: string;
  gross_cents: number;
  withheld_cents: number;
  certificate_status: CertificateStatus;
  requested_on: ISODate | null;
  received_on: ISODate | null;
  applied_on: ISODate | null;
  notes: string | null;
  /** The settlement this withholding came from, when linked. */
  settlement: { id: ID; label: string } | null;
}

/** A settlement that can be linked to a new ledger entry, with the figures to prefill from it. */
export interface SettlementLink {
  id: ID;
  label: string;
  show_date: ISODate;
  promoter: string | null;
  region: string;
  /** Jurisdiction name suggested from the show's region. The CPA can change it. */
  jurisdiction_hint: string;
  gross_cents: number;
  /** Sum of the settlement's withholding deductions. */
  withheld_cents: number;
  /** Jurisdictions already in the ledger for this settlement. */
  in_ledger: string[];
}

export interface WithholdingEntityOption {
  id: ID;
  label: string;
  settlements: SettlementLink[];
}
