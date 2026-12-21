import type { Tone } from "@/components/app/pill";
import type {
  CertificateStatus,
  DeductionKind,
  IntercompanyPair,
  LoanPayment,
  ProposedAdjustment,
  ShowSettlement,
} from "@/lib/db/types";

/** Labels and tones shared by the five music and touring pages. */

export const DEDUCTION_KINDS: DeductionKind[] = [
  "agency_commission",
  "venue_costs",
  "production",
  "vat",
  "withholding",
  "merch_split",
  "vip_split",
  "other",
];

export const DEDUCTION_LABEL: Record<DeductionKind, string> = {
  agency_commission: "Agency commission",
  venue_costs: "Venue costs",
  production: "Production",
  vat: "VAT",
  withholding: "Withholding",
  merch_split: "Merch split",
  vip_split: "VIP split",
  other: "Other",
};

export const SETTLEMENT_STATUS: Record<ShowSettlement["status"], { label: string; tone: Tone }> = {
  awaiting_settlement: { label: "Awaiting settlement", tone: "idle" },
  awaiting_deposit: { label: "Awaiting deposit", tone: "warn" },
  matched: { label: "Matched", tone: "ok" },
  variance: { label: "Variance", tone: "bad" },
  resolved: { label: "Resolved", tone: "idle" },
};

export const CERTIFICATE_STATUSES: CertificateStatus[] = ["not_requested", "requested", "received", "applied_to_return"];

export const CERTIFICATE_STATUS: Record<CertificateStatus, { label: string; tone: Tone; solid?: boolean }> = {
  not_requested: { label: "Not requested", tone: "idle" },
  requested: { label: "Requested", tone: "warn" },
  received: { label: "Received", tone: "ok" },
  applied_to_return: { label: "Applied to Return", tone: "ok", solid: true },
};

export const PAIR_KIND: Record<IntercompanyPair["kind"], string> = {
  transfer: "Transfer",
  card_payment: "Card payment",
  paid_on_behalf: "Paid on behalf",
};

export const PAIR_STATUS: Record<IntercompanyPair["status"], { label: string; tone: Tone }> = {
  suggested: { label: "Suggested", tone: "ai" },
  confirmed: { label: "Confirmed", tone: "ok" },
  rejected: { label: "Rejected", tone: "idle" },
};

export const LOAN_PAYMENT_STATUS: Record<LoanPayment["status"], { label: string; tone: Tone }> = {
  scheduled: { label: "Scheduled", tone: "idle" },
  matched: { label: "Matched", tone: "ok" },
  split_mismatch: { label: "Split mismatch", tone: "bad" },
  missing: { label: "Missing", tone: "bad" },
};

export const ADJUSTMENT_STATUS: Record<ProposedAdjustment["status"], { label: string; tone: Tone }> = {
  proposed: { label: "Proposed", tone: "warn" },
  approved: { label: "Approved", tone: "ai" },
  posted: { label: "Posted", tone: "ok" },
  rejected: { label: "Rejected", tone: "idle" },
};
