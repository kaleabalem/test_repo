import type { ID, PostingRules, Row, TableName, Tables } from "./types";

/**
 * Column defaults, applied by both stores so the demo store and Supabase behave
 * identically (we never rely on database defaults from application code).
 */

export const DEFAULT_POSTING_RULES: PostingRules = {
  blank_vendor_on_feed: true,
  structured_memo: true,
  stop_threshold_cents: 2_500_000,
  auto_lane_under_cents: 50_000,
  personal_card_by_merchant: true,
  batch_size: 8,
  notes: "",
};

const now = () => new Date().toISOString();

type DefaultsMap = { [N in TableName]: () => Partial<Tables[N]> };

export const DEFAULTS: DefaultsMap = {
  users: () => ({ full_name: "", role: "staff", is_active: true, created_at: now() }),
  app_settings: () => ({
    timezone: "America/New_York",
    unanswered_days: 7,
    digest_frequency: "weekly",
    digest_email: null,
    default_batch_size: 8,
    date_window_days: 3,
    practice_name: "Zema Finance LLC",
    updated_at: now(),
  }),
  clients: () => ({
    kind: "business",
    music_modules_enabled: false,
    primary_contact_name: null,
    primary_contact_email: null,
    manager_name: null,
    manager_email: null,
    bookkeeper_name: null,
    bookkeeper_email: null,
    notes: null,
    is_archived: false,
    created_at: now(),
  }),
  entities: () => ({
    entity_type: "operating_llc",
    qbo_company_name: null,
    qbo_subscription: "essentials",
    accounting_basis: "cash",
    ein_last4: null,
    is_excluded: false,
    exclusion_reason: null,
    posting_rules: { ...DEFAULT_POSTING_RULES },
    recon_due_days: 10,
    package_due_day: 20,
    created_at: now(),
  }),
  accounts: () => ({
    institution: "",
    account_type: "checking",
    currency: "USD",
    qbo_account_name: null,
    statement_close_day: 31,
    is_excluded: false,
    exclusion_reason: null,
    feed_status: "ok",
    feed_error_code: null,
    feed_last_synced_on: null,
    is_active: true,
    created_at: now(),
  }),
  coa_accounts: () => ({ detail_type: null, number: null, is_balance_sheet: false, is_active: true }),
  close_periods: () => ({
    status: "not_started",
    package_due_on: null,
    package_sent_at: null,
    notes: null,
    updated_at: now(),
  }),
  account_periods: () => ({
    status: "not_started",
    statement_document_id: null,
    statement_start_date: null,
    statement_end_date: null,
    opening_balance_cents: null,
    ending_balance_cents: null,
    qbo_balance_cents: null,
    feed_cutoff_date: null,
    tieout_run_at: null,
    unexplained_cents: null,
    recon_status: "not_ready",
    recon_due_on: null,
    recon_verified_at: null,
    recon_verified_by: null,
    recon_note: null,
    recon_document_id: null,
    qbo_fingerprint: null,
    updated_at: now(),
  }),
  documents: () => ({
    account_id: null,
    period: null,
    mime_type: "application/octet-stream",
    size_bytes: 0,
    parse_status: "pending",
    parse_summary: null,
    parse_error: null,
    uploaded_at: now(),
  }),
  statement_lines: () => ({
    document_id: null,
    running_balance_cents: null,
    check_number: null,
    ocr_flag: false,
    ocr_note: null,
  }),
  qbo_transactions: () => ({
    document_id: null,
    txn_type: "Expense",
    doc_num: null,
    payee: null,
    memo: null,
    category: null,
    splits: null,
    cleared_status: "uncleared",
    is_voided: false,
  }),
  reconciliation_matches: () => ({
    statement_line_id: null,
    qbo_transaction_id: null,
    discrepancy: null,
    variance_cents: 0,
    days_apart: null,
    note: null,
  }),
  hygiene_alerts: () => ({
    account_id: null,
    period: null,
    severity: "warn",
    detail: "",
    statement_line_ids: [],
    qbo_transaction_ids: [],
    amount_cents: null,
    status: "open",
    resolved_note: null,
    created_at: now(),
  }),
  standing_rules: () => ({
    match_field: "description",
    match_type: "contains",
    direction: "any",
    amount_min_cents: null,
    amount_max_cents: null,
    account_id: null,
    event: "GENERAL",
    bucket: "",
    payee_label: "",
    detail_template: "",
    pre_approved: false,
    created_from_hold_id: null,
    is_active: true,
    times_applied: 0,
    last_applied_on: null,
    created_at: now(),
  }),
  hold_items: () => ({
    statement_line_id: null,
    qbo_transaction_id: null,
    qbo_memo: null,
    suggested_category: null,
    suggested_event: null,
    suggested_bucket: null,
    suggested_payee: null,
    suggested_memo: null,
    confidence: "low",
    evidence_type: "none",
    citation: null,
    hold_reason: null,
    draft_question: null,
    guardrail_flags: [],
    group_key: "",
    source: "rules",
    model: null,
    status: "open",
    decided_category: null,
    decided_event: null,
    decided_bucket: null,
    decided_payee: null,
    decided_memo: null,
    decided_splits: null,
    decided_by: null,
    decided_at: null,
    matched_rule_id: null,
    created_at: now(),
  }),
  qbo_action_batches: () => ({
    status: "draft",
    control_count: 0,
    control_sum_cents: 0,
    approved_by: null,
    approved_at: null,
    started_at: null,
    verified_at: null,
    verified_by: null,
    verification_note: null,
    verification_document_id: null,
    created_at: now(),
  }),
  qbo_action_items: () => ({
    hold_item_id: null,
    statement_line_id: null,
    memo: "",
    payee_blank: true,
    payee: null,
    splits: null,
    status: "pending",
    note: null,
  }),
  open_questions: () => ({
    category: "other",
    internal_context: null,
    hold_item_ids: [],
    amount_cents: null,
    period: null,
    status: "draft",
    first_sent_at: null,
    last_sent_at: null,
    times_sent: 0,
    last_export_id: null,
    client_answer: null,
    answered_at: null,
    answer_source: null,
    superseded_by: null,
    created_at: now(),
  }),
  question_exports: () => ({
    question_ids: [],
    document_id: null,
    sent_at: null,
    sent_to: [],
    created_at: now(),
  }),
  show_settlements: () => ({
    city: "",
    region: "",
    promoter: null,
    currency: "USD",
    gross_guarantee_cents: 0,
    overage_cents: 0,
    deductions: [],
    net_per_settlement_cents: 0,
    expected_account_id: null,
    matched_statement_line_id: null,
    matched_deposit_cents: null,
    variance_cents: null,
    status: "awaiting_settlement",
    document_id: null,
    notes: null,
    created_at: now(),
  }),
  withholding_items: () => ({
    settlement_id: null,
    form: "",
    show_date: null,
    payer: "",
    gross_cents: 0,
    certificate_status: "not_requested",
    requested_on: null,
    received_on: null,
    applied_on: null,
    certificate_document_id: null,
    notes: null,
    created_at: now(),
  }),
  intercompany_pairs: () => ({
    from_statement_line_id: null,
    to_statement_line_id: null,
    kind: "transfer",
    status: "suggested",
    detected_by: "auto",
    note: null,
    created_at: now(),
  }),
  loan_schedules: () => ({
    lender: "",
    payment_account_id: null,
    match_pattern: "",
    notes: null,
    created_at: now(),
  }),
  loan_payments: () => ({
    qbo_row_ref: null,
    qbo_principal_cents: null,
    qbo_interest_cents: null,
    status: "scheduled",
  }),
  proposed_adjustments: () => ({
    qbo_row_ref: null,
    txn_date: null,
    source: "manual",
    status: "proposed",
    decided_by: null,
    decided_at: null,
    created_at: now(),
  }),
  draft_snapshots: () => ({ label: "", line_count: 0, totals: {}, created_at: now() }),
  draft_snapshot_lines: () => ({ bucket: "" }),
  change_logs: () => ({ old_bucket: "", new_bucket: "", created_at: now() }),
  report_lines: () => ({
    amount_cents: 0,
    ytd_cents: null,
    project: null,
    is_intercompany: false,
    sort_order: 0,
    document_id: null,
  }),
  financial_packages: () => ({
    entity_id: null,
    scope: "entity",
    status: "draft",
    commentary: [],
    commentary_source: "rules",
    sections: { pnl: true, balance_sheet: true, project_pnl: false, cash_summary: true, open_items: true },
    to_emails: [],
    cc_emails: [],
    subject: "",
    body: "",
    approved_by: null,
    sent_at: null,
    email_log_id: null,
    created_at: now(),
    updated_at: now(),
  }),
  email_logs: () => ({
    client_id: null,
    to_emails: [],
    cc_emails: [],
    attachment_names: [],
    provider_message_id: null,
    error: null,
    sent_at: now(),
  }),
  audit_logs: () => ({
    subject_id: null,
    client_id: null,
    entity_id: null,
    detail: null,
    created_at: now(),
  }),
  llm_usage: () => ({
    client_id: null,
    entity_id: null,
    period: null,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost_micros: 0,
    job_id: null,
    created_at: now(),
  }),
  jobs: () => ({
    status: "queued",
    account_id: null,
    period: null,
    document_id: null,
    total: 0,
    done: 0,
    attempts: 0,
    error: null,
    cursor: null,
    created_at: now(),
    updated_at: now(),
  }),
  calendar_events: () => ({
    client_id: null,
    entity_id: null,
    kind: "custom",
    recurrence: "none",
    notes: null,
    created_at: now(),
  }),
};

/** The fields a caller must supply. Everything else falls back to DEFAULTS. */
export interface RequiredKeys {
  users: "id" | "email";
  app_settings: never;
  clients: "name" | "code";
  entities: "client_id" | "name" | "short_name";
  accounts: "entity_id" | "name" | "account_mask";
  coa_accounts: "entity_id" | "name" | "account_type";
  close_periods: "entity_id" | "period";
  account_periods: "account_id" | "entity_id" | "period";
  documents:
    | "client_id"
    | "entity_id"
    | "doc_type"
    | "file_name"
    | "sha256"
    | "storage_path"
    | "uploaded_by";
  statement_lines:
    | "account_id"
    | "entity_id"
    | "period"
    | "line_no"
    | "posted_date"
    | "amount_cents"
    | "description";
  qbo_transactions: "entity_id" | "account_id" | "period" | "row_ref" | "txn_date" | "amount_cents";
  reconciliation_matches: "account_period_id" | "account_id" | "entity_id" | "period" | "match_type";
  hygiene_alerts: "entity_id" | "kind" | "title";
  standing_rules: "entity_id" | "name" | "pattern" | "target_category" | "created_by";
  hold_items: "entity_id" | "account_id" | "period" | "txn_date" | "amount_cents" | "bank_description";
  qbo_action_batches: "entity_id" | "account_id" | "period" | "batch_no";
  qbo_action_items:
    | "batch_id"
    | "entity_id"
    | "seq"
    | "match_date"
    | "match_amount_cents"
    | "match_description"
    | "target_category";
  open_questions: "client_id" | "entity_id" | "audience" | "question_no" | "question_text" | "created_by";
  question_exports: "client_id" | "file_name" | "created_by";
  show_settlements: "entity_id" | "show_date" | "venue";
  withholding_items: "entity_id" | "jurisdiction" | "tax_year" | "withheld_cents";
  intercompany_pairs:
    | "client_id"
    | "period"
    | "from_entity_id"
    | "to_entity_id"
    | "from_account_id"
    | "to_account_id"
    | "txn_date"
    | "amount_cents";
  loan_schedules:
    | "entity_id"
    | "name"
    | "original_principal_cents"
    | "annual_rate_bps"
    | "term_months"
    | "first_payment_date"
    | "payment_cents"
    | "liability_account"
    | "interest_account";
  loan_payments:
    | "loan_id"
    | "entity_id"
    | "seq"
    | "due_date"
    | "payment_cents"
    | "principal_cents"
    | "interest_cents"
    | "balance_after_cents";
  proposed_adjustments:
    | "entity_id"
    | "period"
    | "description"
    | "from_account"
    | "to_account"
    | "amount_cents"
    | "reason";
  draft_snapshots: "entity_id" | "period" | "draft_no" | "created_by";
  draft_snapshot_lines:
    | "snapshot_id"
    | "entity_id"
    | "line_key"
    | "txn_date"
    | "description"
    | "amount_cents"
    | "category";
  change_logs:
    | "entity_id"
    | "period"
    | "from_snapshot_id"
    | "to_snapshot_id"
    | "line_key"
    | "txn_date"
    | "description"
    | "amount_cents"
    | "old_category"
    | "new_category";
  report_lines: "entity_id" | "period" | "report" | "section" | "account_name";
  financial_packages: "client_id" | "period";
  email_logs: "kind" | "subject" | "body" | "provider" | "status" | "approved_by";
  audit_logs: "actor" | "action" | "subject_type" | "summary";
  llm_usage: "task" | "model";
  jobs: "kind" | "entity_id";
  calendar_events: "title" | "event_date";
}

/** Shape accepted by `store.insert`. */
export type NewRow<N extends TableName> = Pick<Row<N>, RequiredKeys[N] & keyof Row<N>> &
  Partial<Row<N>>;

export function newId(): ID {
  return crypto.randomUUID();
}

export function withDefaults<N extends TableName>(table: N, row: NewRow<N>): Row<N> {
  const base = DEFAULTS[table]() as Partial<Row<N>>;
  const merged = { ...base, ...stripUndefined(row) } as Row<N> & { id?: ID };
  if (!merged.id) merged.id = newId();
  return merged as Row<N>;
}

function stripUndefined<T extends object>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out as T;
}
