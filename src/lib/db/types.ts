/**
 * Canonical row types for every table. Mirrors supabase/migrations/0001_schema.sql.
 *
 * Conventions
 * - All money is integer cents (`*_cents`). Never floats.
 * - Sign: an amount is signed by its effect on the account balance, so
 *   opening + sum(amounts) = ending. Credit card balances are stored negative
 *   (a liability); the UI flips the sign where QBO expects a positive figure.
 * - Dates are ISO `YYYY-MM-DD` strings, periods are `YYYY-MM`, timestamps are ISO 8601.
 * - Every transactional row carries `entity_id`. Entities are never commingled.
 */

export type ID = string;
export type ISODate = string; // YYYY-MM-DD
export type Period = string; // YYYY-MM
export type Timestamp = string;

// ---------------------------------------------------------------- enums

export const CLOSE_STATUSES = [
  "not_started",
  "statements_uploaded",
  "tied_out",
  "approved_for_qbo",
  "reconciled",
  "package_sent",
] as const;
export type CloseStatus = (typeof CLOSE_STATUSES)[number];

export type Confidence = "high" | "medium" | "low";
export type EvidenceType = "standing_rule" | "document" | "qbo_memo" | "payee_only" | "none";

export type AccountType = "checking" | "savings" | "credit_card" | "wallet" | "loan" | "other";
export type EntityType =
  | "operating_llc"
  | "touring_llc"
  | "studio_llc"
  | "foundation"
  | "individual"
  | "other";

export const DOC_TYPES = [
  "bank_statement",
  "card_statement",
  "qbo_transaction_detail",
  "qbo_transaction_list",
  "qbo_pnl",
  "qbo_balance_sheet",
  "qbo_account_list",
  "settlement",
  "invoice",
  "loan_schedule",
  "wire_confirmation",
  "client_answers",
  "screenshot",
  "other",
] as const;
export type DocType = (typeof DOC_TYPES)[number];

export type ParseStatus = "pending" | "parsing" | "parsed" | "needs_review" | "failed" | "not_applicable";

export type MatchType = "exact" | "date_window" | "manual" | "unmatched_statement" | "unmatched_qbo";
export type Discrepancy =
  | "missing_after_cutoff"
  | "missing_before_cutoff"
  | "qbo_only"
  | "amount_mismatch";

export type HygieneKind =
  | "duplicate_charge"
  | "voided_but_cleared"
  | "self_coded_ach"
  | "card_payment_as_expense"
  | "feed_error"
  | "commingling"
  | "label_advance_as_income"
  | "loan_split_mismatch"
  | "closed_period_drift"
  | "ocr_ambiguity";

export type HoldStatus =
  | "open"
  | "approved"
  | "client_question"
  | "internal_question"
  | "batched"
  | "posted"
  | "dismissed";

export type BatchStatus = "draft" | "approved" | "in_progress" | "verified" | "failed";
export type ActionItemStatus = "pending" | "done" | "skipped" | "mismatch";
export type ReconStatus = "not_ready" | "ready" | "in_progress" | "verified";

export const QUESTION_CATEGORIES = [
  "bank_deposits",
  "card_bank_charges",
  "settlements",
  "personal_owner",
  "transfers_intercompany",
  "tax_withholding",
  "documents_needed",
  "other",
] as const;
export type QuestionCategory = (typeof QUESTION_CATEGORIES)[number];
export type QuestionStatus = "draft" | "open" | "answered" | "superseded" | "closed";

export type CertificateStatus = "not_requested" | "requested" | "received" | "applied_to_return";

// ---------------------------------------------------------------- core registry

export interface User {
  id: ID;
  email: string;
  full_name: string;
  role: "principal" | "staff";
  is_active: boolean;
  created_at: Timestamp;
}

export interface AppSettings {
  id: ID;
  timezone: string; // IANA, e.g. America/New_York
  unanswered_days: number; // client questions older than this raise a reminder
  digest_frequency: "off" | "daily" | "weekly";
  digest_email: string | null;
  default_batch_size: number; // 5 to 10
  date_window_days: number; // tie-out matching window
  practice_name: string;
  updated_at: Timestamp;
}

export interface Client {
  id: ID;
  name: string;
  code: string; // short code shown in dense tables
  kind: "touring_artist" | "business" | "individual";
  music_modules_enabled: boolean;
  primary_contact_name: string | null;
  primary_contact_email: string | null;
  manager_name: string | null;
  manager_email: string | null;
  bookkeeper_name: string | null;
  bookkeeper_email: string | null;
  notes: string | null;
  is_archived: boolean;
  created_at: Timestamp;
}

/** Entity-specific QBO posting conventions. Fed to the classifier and to the Claude for Chrome prompt. */
export interface PostingRules {
  /** Keep Vendor/Payee blank on bank-feed lines. */
  blank_vendor_on_feed: boolean;
  /** Enforce `EVENT | BUCKET | PAYEE | DETAIL || bank text`. */
  structured_memo: boolean;
  /** Unknown payees or receipts at or above this amount always stop for the CPA. */
  stop_threshold_cents: number;
  /** Same-day, same-amount charges under this amount join the pre-approved lane. Null disables. */
  auto_lane_under_cents: number | null;
  /** Personal card charges are categorized by merchant instead of defaulting to Owner Draws. */
  personal_card_by_merchant: boolean;
  /** Lines per Claude for Chrome batch. */
  batch_size: number;
  /** Free-form conventions appended to prompts. */
  notes: string;
}

export interface Entity {
  id: ID;
  client_id: ID;
  name: string;
  short_name: string;
  entity_type: EntityType;
  qbo_company_name: string | null;
  qbo_subscription: "simple_start" | "essentials" | "plus" | "advanced" | "ledger" | "none";
  accounting_basis: "cash" | "accrual";
  ein_last4: string | null; // last 4 only, never the full EIN
  /** Excluded / Non-LLC (Coogan trusts, separate foundations). Never swept into closes or combined views. */
  is_excluded: boolean;
  exclusion_reason: string | null;
  posting_rules: PostingRules;
  /** Recon target: days after statement close. */
  recon_due_days: number;
  /** Package target: day of the following month. */
  package_due_day: number;
  created_at: Timestamp;
}

export interface Account {
  id: ID;
  entity_id: ID;
  name: string;
  institution: string;
  account_type: AccountType;
  currency: string;
  account_mask: string; // last 4 only
  qbo_account_name: string | null;
  statement_close_day: number; // 1 to 31; 31 means month end
  is_excluded: boolean;
  exclusion_reason: string | null;
  feed_status: "ok" | "error" | "disconnected" | "manual";
  feed_error_code: string | null; // e.g. "377"
  feed_last_synced_on: ISODate | null;
  is_active: boolean;
  created_at: Timestamp;
}

export interface CoaAccount {
  id: ID;
  entity_id: ID;
  name: string;
  account_type: string; // Income, Expenses, Cost of Goods Sold, Bank, Credit Card, Other Current Liability, ...
  detail_type: string | null;
  number: string | null;
  is_balance_sheet: boolean;
  is_active: boolean;
}

// ---------------------------------------------------------------- close tracking

/** Entity + month. Holds the package state for the close. */
export interface ClosePeriod {
  id: ID;
  entity_id: ID;
  period: Period;
  status: CloseStatus; // rollup: the least advanced included account
  package_due_on: ISODate | null;
  package_sent_at: Timestamp | null;
  notes: string | null;
  updated_at: Timestamp;
}

/** Account + month. One cell of the close matrix. */
export interface AccountPeriod {
  id: ID;
  account_id: ID;
  entity_id: ID;
  period: Period;
  status: CloseStatus;
  statement_document_id: ID | null;
  statement_start_date: ISODate | null;
  statement_end_date: ISODate | null;
  opening_balance_cents: number | null;
  ending_balance_cents: number | null;
  /** QBO register balance as of the statement end date, from the QBO export. */
  qbo_balance_cents: number | null;
  /** Date through which the QBO bank feed had loaded when the export was taken. */
  feed_cutoff_date: ISODate | null;
  tieout_run_at: Timestamp | null;
  /** Statement minus QBO, minus every explained item. Zero means fully explained. */
  unexplained_cents: number | null;
  recon_status: ReconStatus;
  recon_due_on: ISODate | null;
  recon_verified_at: Timestamp | null;
  recon_verified_by: string | null;
  recon_note: string | null;
  recon_document_id: ID | null;
  /** Fingerprint of the QBO register at verification, for the closed-period drift detector. */
  qbo_fingerprint: string | null;
  updated_at: Timestamp;
}

// ---------------------------------------------------------------- documents & lines

export interface ParseSummary {
  line_count?: number;
  opening_balance_cents?: number | null;
  ending_balance_cents?: number | null;
  statement_end_date?: ISODate | null;
  /** Sum of parsed lines agrees with ending minus opening. */
  balances_foot?: boolean;
  foot_variance_cents?: number;
  ambiguities?: { line_no: number | null; note: string }[];
  parser?: "csv" | "claude" | "manual";
  model?: string;
  /** Supporting documents: the few facts that let the document back a classification. */
  facts?: {
    kind: string;
    party: string | null;
    doc_date: ISODate | null;
    total_cents: number | null;
    summary: string;
  };
}

export interface DocumentRow {
  id: ID;
  client_id: ID;
  entity_id: ID;
  account_id: ID | null;
  period: Period | null;
  doc_type: DocType;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  storage_path: string;
  parse_status: ParseStatus;
  parse_summary: ParseSummary | null;
  parse_error: string | null;
  uploaded_by: string;
  uploaded_at: Timestamp;
}

export interface StatementLine {
  id: ID;
  document_id: ID | null;
  account_id: ID;
  entity_id: ID;
  period: Period;
  line_no: number;
  posted_date: ISODate;
  amount_cents: number;
  description: string;
  running_balance_cents: number | null;
  check_number: string | null;
  /** Parser was unsure of a digit or date. Needs human verification. */
  ocr_flag: boolean;
  ocr_note: string | null;
}

export interface QboTransaction {
  id: ID;
  document_id: ID | null;
  entity_id: ID;
  /** The bank or card register this line sits in. */
  account_id: ID;
  period: Period;
  /** QBO row reference from the export, cited everywhere this line is used. */
  row_ref: string;
  txn_date: ISODate;
  txn_type: string; // Expense, Deposit, Transfer, Check, Credit Card Payment, Journal Entry, ...
  doc_num: string | null;
  payee: string | null;
  memo: string | null;
  /** Split / category account. */
  category: string | null;
  amount_cents: number;
  /** Split detail when category is "-Split-" (e.g. loan principal and interest). */
  splits: Split[] | null;
  cleared_status: "cleared" | "reconciled" | "uncleared";
  is_voided: boolean;
}

export interface ReconciliationMatch {
  id: ID;
  account_period_id: ID;
  account_id: ID;
  entity_id: ID;
  period: Period;
  statement_line_id: ID | null;
  qbo_transaction_id: ID | null;
  match_type: MatchType;
  discrepancy: Discrepancy | null;
  /** Statement amount minus QBO amount. */
  variance_cents: number;
  days_apart: number | null;
  note: string | null;
}

export interface HygieneAlert {
  id: ID;
  entity_id: ID;
  account_id: ID | null;
  period: Period | null;
  kind: HygieneKind;
  severity: "info" | "warn" | "critical";
  title: string;
  detail: string;
  /** Source rows this alert cites. */
  statement_line_ids: ID[];
  qbo_transaction_ids: ID[];
  amount_cents: number | null;
  status: "open" | "acknowledged" | "resolved";
  resolved_note: string | null;
  created_at: Timestamp;
}

// ---------------------------------------------------------------- rules & holds

export interface StandingRule {
  id: ID;
  entity_id: ID;
  name: string;
  match_field: "description" | "memo";
  match_type: "contains" | "starts_with" | "exact" | "regex";
  pattern: string;
  direction: "any" | "inflow" | "outflow";
  amount_min_cents: number | null;
  amount_max_cents: number | null;
  /** Limit to one account. Null applies to every account in the entity. */
  account_id: ID | null;
  target_category: string;
  event: string;
  bucket: string;
  payee_label: string;
  /** DETAIL part of the memo. Supports {month}, {date}, {amount}. */
  detail_template: string;
  /** Matching lines skip individual triage. The batch still needs the CPA's approval click. */
  pre_approved: boolean;
  created_from_hold_id: ID | null;
  is_active: boolean;
  times_applied: number;
  last_applied_on: ISODate | null;
  created_by: string;
  created_at: Timestamp;
}

export interface Split {
  category: string;
  amount_cents: number;
  memo: string;
}

export type GuardrailFlag =
  | "over_stop_threshold"
  | "label_advance"
  | "related_party"
  | "commingling"
  | "possible_intercompany"
  | "personal"
  | "tax";

export interface HoldItem {
  id: ID;
  entity_id: ID;
  account_id: ID;
  period: Period;
  statement_line_id: ID | null;
  qbo_transaction_id: ID | null;
  txn_date: ISODate;
  amount_cents: number;
  bank_description: string;
  qbo_memo: string | null;
  // suggestion
  suggested_category: string | null;
  suggested_event: string | null;
  suggested_bucket: string | null;
  suggested_payee: string | null;
  suggested_memo: string | null;
  confidence: Confidence;
  evidence_type: EvidenceType;
  citation: string | null;
  hold_reason: string | null;
  draft_question: string | null;
  guardrail_flags: GuardrailFlag[];
  /** Normalized payee used to group repetitive charges for bulk actions. */
  group_key: string;
  source: "claude" | "rules" | "manual";
  model: string | null;
  // decision
  status: HoldStatus;
  decided_category: string | null;
  decided_event: string | null;
  decided_bucket: string | null;
  decided_payee: string | null;
  decided_memo: string | null;
  decided_splits: Split[] | null;
  decided_by: string | null;
  decided_at: Timestamp | null;
  matched_rule_id: ID | null;
  created_at: Timestamp;
}

// ---------------------------------------------------------------- Claude for Chrome bridge

export interface QboActionBatch {
  id: ID;
  entity_id: ID;
  account_id: ID;
  period: Period;
  batch_no: number;
  status: BatchStatus;
  /** Control totals echoed back by Claude for Chrome. */
  control_count: number;
  control_sum_cents: number;
  approved_by: string | null;
  approved_at: Timestamp | null;
  started_at: Timestamp | null;
  verified_at: Timestamp | null;
  verified_by: string | null;
  verification_note: string | null;
  verification_document_id: ID | null;
  created_at: Timestamp;
}

export interface QboActionItem {
  id: ID;
  batch_id: ID;
  entity_id: ID;
  hold_item_id: ID | null;
  statement_line_id: ID | null;
  seq: number;
  match_date: ISODate;
  match_amount_cents: number;
  match_description: string;
  target_category: string;
  memo: string;
  payee_blank: boolean;
  payee: string | null;
  splits: Split[] | null;
  status: ActionItemStatus;
  note: string | null;
}

// ---------------------------------------------------------------- open items

export interface OpenQuestion {
  id: ID;
  client_id: ID;
  entity_id: ID;
  audience: "client" | "internal";
  category: QuestionCategory;
  /** Stable per-client number, so follow-ups reference the same item. */
  question_no: number;
  question_text: string;
  /** CPA-only context. Never exported. */
  internal_context: string | null;
  hold_item_ids: ID[];
  amount_cents: number | null;
  period: Period | null;
  status: QuestionStatus;
  first_sent_at: Timestamp | null;
  last_sent_at: Timestamp | null;
  times_sent: number;
  last_export_id: ID | null;
  client_answer: string | null;
  answered_at: Timestamp | null;
  answer_source: "excel_import" | "manual" | "email" | null;
  superseded_by: ID | null;
  created_by: string;
  created_at: Timestamp;
}

export interface QuestionExport {
  id: ID;
  client_id: ID;
  file_name: string;
  question_ids: ID[];
  document_id: ID | null;
  sent_at: Timestamp | null;
  sent_to: string[];
  created_by: string;
  created_at: Timestamp;
}

// ---------------------------------------------------------------- music & touring

export type DeductionKind =
  | "agency_commission"
  | "venue_costs"
  | "production"
  | "vat"
  | "withholding"
  | "merch_split"
  | "vip_split"
  | "other";

export interface Deduction {
  label: string;
  kind: DeductionKind;
  amount_cents: number;
}

export interface ShowSettlement {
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
  /** Gross plus overage minus deductions, stored so it can be cited. */
  net_per_settlement_cents: number;
  expected_account_id: ID | null;
  matched_statement_line_id: ID | null;
  matched_deposit_cents: number | null;
  /** Matched deposit minus net per settlement. Never forced to zero. */
  variance_cents: number | null;
  status: "awaiting_settlement" | "awaiting_deposit" | "matched" | "variance" | "resolved";
  document_id: ID | null;
  notes: string | null;
  created_at: Timestamp;
}

export interface WithholdingItem {
  id: ID;
  entity_id: ID;
  settlement_id: ID | null;
  jurisdiction: string; // CA, MN, Canada, UK, ...
  form: string; // 592-B, NR4, FEU, ...
  tax_year: number;
  show_date: ISODate | null;
  payer: string;
  gross_cents: number;
  withheld_cents: number;
  certificate_status: CertificateStatus;
  requested_on: ISODate | null;
  received_on: ISODate | null;
  applied_on: ISODate | null;
  certificate_document_id: ID | null;
  notes: string | null;
  created_at: Timestamp;
}

export interface IntercompanyPair {
  id: ID;
  client_id: ID;
  period: Period;
  from_entity_id: ID;
  to_entity_id: ID;
  from_account_id: ID;
  to_account_id: ID;
  from_statement_line_id: ID | null;
  to_statement_line_id: ID | null;
  txn_date: ISODate;
  amount_cents: number; // positive
  kind: "transfer" | "card_payment" | "paid_on_behalf";
  status: "suggested" | "confirmed" | "rejected";
  detected_by: "auto" | "manual";
  note: string | null;
  created_at: Timestamp;
}

export interface LoanSchedule {
  id: ID;
  entity_id: ID;
  name: string;
  lender: string;
  original_principal_cents: number;
  annual_rate_bps: number;
  term_months: number;
  first_payment_date: ISODate;
  payment_cents: number;
  liability_account: string;
  interest_account: string;
  payment_account_id: ID | null;
  /** Bank text that identifies the payment. */
  match_pattern: string;
  notes: string | null;
  created_at: Timestamp;
}

export interface LoanPayment {
  id: ID;
  loan_id: ID;
  entity_id: ID;
  seq: number;
  due_date: ISODate;
  payment_cents: number;
  principal_cents: number;
  interest_cents: number;
  balance_after_cents: number;
  qbo_row_ref: string | null;
  qbo_principal_cents: number | null;
  qbo_interest_cents: number | null;
  status: "scheduled" | "matched" | "split_mismatch" | "missing";
}

// ---------------------------------------------------------------- adjustments, drafts, audit

export interface ProposedAdjustment {
  id: ID;
  entity_id: ID;
  period: Period;
  qbo_row_ref: string | null;
  txn_date: ISODate | null;
  description: string;
  from_account: string;
  to_account: string;
  amount_cents: number;
  reason: string;
  source: "tieout" | "guardrail" | "loan" | "client_answer" | "manual";
  status: "proposed" | "approved" | "posted" | "rejected";
  decided_by: string | null;
  decided_at: Timestamp | null;
  created_at: Timestamp;
}

export interface DraftSnapshot {
  id: ID;
  entity_id: ID;
  period: Period;
  draft_no: number;
  label: string;
  line_count: number;
  /** Net amount by category at snapshot time. */
  totals: Record<string, number>;
  created_by: string;
  created_at: Timestamp;
}

export interface DraftSnapshotLine {
  id: ID;
  snapshot_id: ID;
  entity_id: ID;
  /** Statement line id, stable across drafts. */
  line_key: string;
  txn_date: ISODate;
  description: string;
  amount_cents: number;
  category: string;
  bucket: string;
}

export interface ChangeLog {
  id: ID;
  entity_id: ID;
  period: Period;
  from_snapshot_id: ID;
  to_snapshot_id: ID;
  line_key: string;
  txn_date: ISODate;
  description: string;
  amount_cents: number;
  old_category: string;
  new_category: string;
  old_bucket: string;
  new_bucket: string;
  created_at: Timestamp;
}

export interface ReportLine {
  id: ID;
  entity_id: ID;
  period: Period;
  report: "pnl" | "balance_sheet";
  section: string; // Income, Cost of Goods Sold, Expenses, Other Income, Other Expenses | Assets, Liabilities, Equity
  account_name: string;
  /** P&L: month activity. Balance sheet: balance at period end. */
  amount_cents: number;
  /** P&L only. */
  ytd_cents: number | null;
  /** Optional project / tour tag for the project P&L. */
  project: string | null;
  /** Eliminated in the Combined View. */
  is_intercompany: boolean;
  sort_order: number;
  document_id: ID | null;
}

export interface PackageSections {
  pnl: boolean;
  balance_sheet: boolean;
  project_pnl: boolean;
  cash_summary: boolean;
  open_items: boolean;
}

export interface FinancialPackage {
  id: ID;
  client_id: ID;
  /** Null for a combined multi-entity package. */
  entity_id: ID | null;
  scope: "entity" | "combined";
  period: Period;
  status: "draft" | "sent";
  commentary: string[];
  commentary_source: "claude" | "rules" | "manual";
  sections: PackageSections;
  to_emails: string[];
  cc_emails: string[];
  subject: string;
  body: string;
  approved_by: string | null;
  sent_at: Timestamp | null;
  email_log_id: ID | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface EmailLog {
  id: ID;
  client_id: ID | null;
  /** `test` is the system check's test email to the practice's own address. */
  kind: "open_items" | "package" | "digest" | "test";
  to_emails: string[];
  cc_emails: string[];
  subject: string;
  body: string;
  attachment_names: string[];
  provider: "resend" | "simulated";
  provider_message_id: string | null;
  status: "sent" | "simulated" | "failed";
  error: string | null;
  approved_by: string;
  sent_at: Timestamp;
}

export interface AuditLog {
  id: ID;
  actor: string;
  action: string; // e.g. document.upload, hold.approve, rule.create, batch.approve, email.send
  subject_type: string;
  subject_id: ID | null;
  client_id: ID | null;
  entity_id: ID | null;
  summary: string;
  detail: Record<string, unknown> | null;
  created_at: Timestamp;
}

export interface LlmUsage {
  id: ID;
  client_id: ID | null;
  entity_id: ID | null;
  period: Period | null;
  task: "extract" | "categorize" | "tieout_explain" | "question" | "commentary" | "system_check";
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  /** Millionths of a US dollar. */
  cost_micros: number;
  job_id: ID | null;
  created_at: Timestamp;
}

export interface Job {
  id: ID;
  kind: "parse_document" | "categorize";
  status: "queued" | "running" | "done" | "failed";
  entity_id: ID;
  account_id: ID | null;
  period: Period | null;
  document_id: ID | null;
  total: number;
  done: number;
  attempts: number;
  error: string | null;
  /** Resume point: ids already processed. */
  cursor: { processed_ids?: ID[]; note?: string } | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface CalendarEvent {
  id: ID;
  client_id: ID | null;
  entity_id: ID | null;
  title: string;
  event_date: ISODate;
  kind: "tax" | "reporting" | "custom";
  recurrence: "none" | "monthly" | "quarterly" | "annual";
  notes: string | null;
  created_at: Timestamp;
}

// ---------------------------------------------------------------- table map

export interface Tables {
  users: User;
  app_settings: AppSettings;
  clients: Client;
  entities: Entity;
  accounts: Account;
  coa_accounts: CoaAccount;
  close_periods: ClosePeriod;
  account_periods: AccountPeriod;
  documents: DocumentRow;
  statement_lines: StatementLine;
  qbo_transactions: QboTransaction;
  reconciliation_matches: ReconciliationMatch;
  hygiene_alerts: HygieneAlert;
  standing_rules: StandingRule;
  hold_items: HoldItem;
  qbo_action_batches: QboActionBatch;
  qbo_action_items: QboActionItem;
  open_questions: OpenQuestion;
  question_exports: QuestionExport;
  show_settlements: ShowSettlement;
  withholding_items: WithholdingItem;
  intercompany_pairs: IntercompanyPair;
  loan_schedules: LoanSchedule;
  loan_payments: LoanPayment;
  proposed_adjustments: ProposedAdjustment;
  draft_snapshots: DraftSnapshot;
  draft_snapshot_lines: DraftSnapshotLine;
  change_logs: ChangeLog;
  report_lines: ReportLine;
  financial_packages: FinancialPackage;
  email_logs: EmailLog;
  audit_logs: AuditLog;
  llm_usage: LlmUsage;
  jobs: Job;
  calendar_events: CalendarEvent;
}

export type TableName = keyof Tables;
export type Row<T extends TableName> = Tables[T];

/** Order tables must be inserted in to satisfy foreign keys. Used by the seed generator. */
export const TABLE_ORDER: TableName[] = [
  "users",
  "app_settings",
  "clients",
  "entities",
  "accounts",
  "coa_accounts",
  "close_periods",
  "documents",
  "account_periods",
  "statement_lines",
  "qbo_transactions",
  "reconciliation_matches",
  "hygiene_alerts",
  "standing_rules",
  "hold_items",
  "qbo_action_batches",
  "qbo_action_items",
  "question_exports",
  "open_questions",
  "show_settlements",
  "withholding_items",
  "intercompany_pairs",
  "loan_schedules",
  "loan_payments",
  "proposed_adjustments",
  "draft_snapshots",
  "draft_snapshot_lines",
  "change_logs",
  "report_lines",
  "email_logs",
  "financial_packages",
  "audit_logs",
  "llm_usage",
  "jobs",
  "calendar_events",
];

/** Columns stored as jsonb. Everything else is a scalar or a Postgres array. */
export const JSON_COLUMNS: Partial<Record<TableName, string[]>> = {
  entities: ["posting_rules"],
  documents: ["parse_summary"],
  qbo_transactions: ["splits"],
  hold_items: ["decided_splits"],
  qbo_action_items: ["splits"],
  show_settlements: ["deductions"],
  draft_snapshots: ["totals"],
  financial_packages: ["sections"],
  audit_logs: ["detail"],
  jobs: ["cursor"],
};
