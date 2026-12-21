-- ZEMA Finance: QBO Reconciliation & Monthly Close Dashboard
-- Core schema. Mirrors src/lib/db/types.ts.
--
-- Conventions
--   * Money is integer cents (bigint). No floats, so variances are exact.
--   * Amounts are signed by their effect on the account balance:
--     opening + sum(amounts) = ending. Card balances are negative (a liability).
--   * Periods are 'YYYY-MM' text. Dates are date. Timestamps are timestamptz.
--   * Entity separation is enforced with composite foreign keys: a line can only
--     point at an account that belongs to the same entity.

create extension if not exists pgcrypto;

-- ------------------------------------------------------------------ access

-- Invite-only allowlist. Only these emails may ever become ZEMA users.
create table public.allowed_emails (
  email text primary key check (email = lower(email)),
  role text not null default 'staff' check (role in ('principal', 'staff')),
  full_name text,
  created_at timestamptz not null default now()
);

create table public.users (
  id uuid primary key references auth.users (id) on delete cascade,
  email text not null unique,
  full_name text not null default '',
  role text not null default 'staff' check (role in ('principal', 'staff')),
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

create table public.app_settings (
  id uuid primary key default gen_random_uuid(),
  timezone text not null default 'America/New_York',
  unanswered_days integer not null default 7 check (unanswered_days > 0),
  digest_frequency text not null default 'weekly' check (digest_frequency in ('off', 'daily', 'weekly')),
  digest_email text,
  default_batch_size integer not null default 8 check (default_batch_size between 1 and 25),
  date_window_days integer not null default 3 check (date_window_days between 0 and 10),
  practice_name text not null default 'Zema Finance LLC',
  updated_at timestamptz not null default now()
);

-- ------------------------------------------------------------------ registry

create table public.clients (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  code text not null unique,
  kind text not null default 'business' check (kind in ('touring_artist', 'business', 'individual')),
  music_modules_enabled boolean not null default false,
  primary_contact_name text,
  primary_contact_email text,
  manager_name text,
  manager_email text,
  bookkeeper_name text,
  bookkeeper_email text,
  notes text,
  is_archived boolean not null default false,
  created_at timestamptz not null default now()
);

create table public.entities (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references public.clients (id) on delete restrict,
  name text not null,
  short_name text not null,
  entity_type text not null default 'operating_llc'
    check (entity_type in ('operating_llc', 'touring_llc', 'studio_llc', 'foundation', 'individual', 'other')),
  qbo_company_name text,
  qbo_subscription text not null default 'essentials'
    check (qbo_subscription in ('simple_start', 'essentials', 'plus', 'advanced', 'ledger', 'none')),
  accounting_basis text not null default 'cash' check (accounting_basis in ('cash', 'accrual')),
  ein_last4 text check (ein_last4 is null or ein_last4 ~ '^[0-9]{4}$'),
  is_excluded boolean not null default false,
  exclusion_reason text,
  posting_rules jsonb not null default '{}'::jsonb,
  recon_due_days integer not null default 10,
  package_due_day integer not null default 20 check (package_due_day between 1 and 28),
  created_at timestamptz not null default now(),
  unique (id, client_id)
);
create index entities_client_idx on public.entities (client_id);

create table public.accounts (
  id uuid primary key default gen_random_uuid(),
  entity_id uuid not null references public.entities (id) on delete restrict,
  name text not null,
  institution text not null default '',
  account_type text not null default 'checking'
    check (account_type in ('checking', 'savings', 'credit_card', 'wallet', 'loan', 'other')),
  currency text not null default 'USD',
  -- Last 4 only. Full account numbers are never stored in this table.
  account_mask text not null check (account_mask ~ '^[0-9A-Za-z]{2,4}$'),
  qbo_account_name text,
  statement_close_day integer not null default 31 check (statement_close_day between 1 and 31),
  is_excluded boolean not null default false,
  exclusion_reason text,
  feed_status text not null default 'ok' check (feed_status in ('ok', 'error', 'disconnected', 'manual')),
  feed_error_code text,
  feed_last_synced_on date,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (id, entity_id)
);
create index accounts_entity_idx on public.accounts (entity_id);

create table public.coa_accounts (
  id uuid primary key default gen_random_uuid(),
  entity_id uuid not null references public.entities (id) on delete cascade,
  name text not null,
  account_type text not null,
  detail_type text,
  number text,
  is_balance_sheet boolean not null default false,
  is_active boolean not null default true,
  unique (entity_id, name)
);

-- ------------------------------------------------------------------ close tracking

create table public.close_periods (
  id uuid primary key default gen_random_uuid(),
  entity_id uuid not null references public.entities (id) on delete cascade,
  period text not null check (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  status text not null default 'not_started'
    check (status in ('not_started', 'statements_uploaded', 'tied_out', 'approved_for_qbo', 'reconciled', 'package_sent')),
  package_due_on date,
  package_sent_at timestamptz,
  notes text,
  updated_at timestamptz not null default now(),
  unique (entity_id, period)
);

create table public.documents (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references public.clients (id) on delete restrict,
  entity_id uuid not null,
  account_id uuid,
  period text check (period is null or period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  doc_type text not null,
  file_name text not null,
  mime_type text not null default 'application/octet-stream',
  size_bytes bigint not null default 0,
  sha256 text not null,
  storage_path text not null,
  parse_status text not null default 'pending'
    check (parse_status in ('pending', 'parsing', 'parsed', 'needs_review', 'failed', 'not_applicable')),
  parse_summary jsonb,
  parse_error text,
  uploaded_by text not null,
  uploaded_at timestamptz not null default now(),
  -- The document's entity must belong to the document's client.
  foreign key (entity_id, client_id) references public.entities (id, client_id) on delete restrict,
  -- If filed against an account, that account must belong to the same entity.
  foreign key (account_id, entity_id) references public.accounts (id, entity_id) on delete restrict,
  -- Duplicate-file detection is per entity: the same statement may not be filed twice.
  unique (entity_id, sha256)
);
create index documents_entity_period_idx on public.documents (entity_id, period);

create table public.account_periods (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null,
  entity_id uuid not null,
  period text not null check (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  status text not null default 'not_started'
    check (status in ('not_started', 'statements_uploaded', 'tied_out', 'approved_for_qbo', 'reconciled', 'package_sent')),
  statement_document_id uuid references public.documents (id) on delete set null,
  statement_start_date date,
  statement_end_date date,
  opening_balance_cents bigint,
  ending_balance_cents bigint,
  qbo_balance_cents bigint,
  feed_cutoff_date date,
  tieout_run_at timestamptz,
  unexplained_cents bigint,
  recon_status text not null default 'not_ready'
    check (recon_status in ('not_ready', 'ready', 'in_progress', 'verified')),
  recon_due_on date,
  recon_verified_at timestamptz,
  recon_verified_by text,
  recon_note text,
  recon_document_id uuid references public.documents (id) on delete set null,
  qbo_fingerprint text,
  updated_at timestamptz not null default now(),
  foreign key (account_id, entity_id) references public.accounts (id, entity_id) on delete cascade,
  unique (account_id, period),
  unique (id, entity_id),
  -- A reconciliation may only be marked verified when nothing is unexplained. Never plug.
  constraint recon_verified_requires_zero
    check (recon_status <> 'verified' or coalesce(unexplained_cents, 0) = 0)
);
create index account_periods_entity_period_idx on public.account_periods (entity_id, period);

-- ------------------------------------------------------------------ lines

create table public.statement_lines (
  id uuid primary key default gen_random_uuid(),
  document_id uuid references public.documents (id) on delete set null,
  account_id uuid not null,
  entity_id uuid not null,
  period text not null,
  line_no integer not null,
  posted_date date not null,
  amount_cents bigint not null,
  description text not null,
  running_balance_cents bigint,
  check_number text,
  ocr_flag boolean not null default false,
  ocr_note text,
  foreign key (account_id, entity_id) references public.accounts (id, entity_id) on delete cascade,
  unique (id, entity_id)
);
create index statement_lines_account_period_idx on public.statement_lines (account_id, period);
create index statement_lines_entity_period_idx on public.statement_lines (entity_id, period);

create table public.qbo_transactions (
  id uuid primary key default gen_random_uuid(),
  document_id uuid references public.documents (id) on delete set null,
  entity_id uuid not null,
  account_id uuid not null,
  period text not null,
  row_ref text not null,
  txn_date date not null,
  txn_type text not null default 'Expense',
  doc_num text,
  payee text,
  memo text,
  category text,
  amount_cents bigint not null,
  splits jsonb,
  cleared_status text not null default 'uncleared' check (cleared_status in ('cleared', 'reconciled', 'uncleared')),
  is_voided boolean not null default false,
  foreign key (account_id, entity_id) references public.accounts (id, entity_id) on delete cascade,
  unique (id, entity_id)
);
create index qbo_transactions_account_period_idx on public.qbo_transactions (account_id, period);
create index qbo_transactions_entity_period_idx on public.qbo_transactions (entity_id, period);

create table public.reconciliation_matches (
  id uuid primary key default gen_random_uuid(),
  account_period_id uuid not null,
  account_id uuid not null,
  entity_id uuid not null,
  period text not null,
  statement_line_id uuid,
  qbo_transaction_id uuid,
  match_type text not null
    check (match_type in ('exact', 'date_window', 'manual', 'unmatched_statement', 'unmatched_qbo')),
  discrepancy text
    check (discrepancy is null or discrepancy in ('missing_after_cutoff', 'missing_before_cutoff', 'qbo_only', 'amount_mismatch')),
  variance_cents bigint not null default 0,
  days_apart integer,
  note text,
  foreign key (account_period_id, entity_id) references public.account_periods (id, entity_id) on delete cascade,
  foreign key (statement_line_id, entity_id) references public.statement_lines (id, entity_id) on delete cascade,
  foreign key (qbo_transaction_id, entity_id) references public.qbo_transactions (id, entity_id) on delete cascade,
  check (statement_line_id is not null or qbo_transaction_id is not null)
);
create index reconciliation_matches_ap_idx on public.reconciliation_matches (account_period_id);

create table public.hygiene_alerts (
  id uuid primary key default gen_random_uuid(),
  entity_id uuid not null references public.entities (id) on delete cascade,
  account_id uuid,
  period text,
  kind text not null,
  severity text not null default 'warn' check (severity in ('info', 'warn', 'critical')),
  title text not null,
  detail text not null default '',
  statement_line_ids uuid[] not null default '{}',
  qbo_transaction_ids uuid[] not null default '{}',
  amount_cents bigint,
  status text not null default 'open' check (status in ('open', 'acknowledged', 'resolved')),
  resolved_note text,
  created_at timestamptz not null default now(),
  foreign key (account_id, entity_id) references public.accounts (id, entity_id) on delete cascade
);
create index hygiene_alerts_entity_idx on public.hygiene_alerts (entity_id, period);

-- ------------------------------------------------------------------ rules & holds

create table public.standing_rules (
  id uuid primary key default gen_random_uuid(),
  entity_id uuid not null references public.entities (id) on delete cascade,
  name text not null,
  match_field text not null default 'description' check (match_field in ('description', 'memo')),
  match_type text not null default 'contains' check (match_type in ('contains', 'starts_with', 'exact', 'regex')),
  pattern text not null check (length(pattern) > 0),
  direction text not null default 'any' check (direction in ('any', 'inflow', 'outflow')),
  amount_min_cents bigint,
  amount_max_cents bigint,
  account_id uuid,
  target_category text not null,
  event text not null default 'GENERAL',
  bucket text not null default '',
  payee_label text not null default '',
  detail_template text not null default '',
  pre_approved boolean not null default false,
  created_from_hold_id uuid,
  is_active boolean not null default true,
  times_applied integer not null default 0,
  last_applied_on date,
  created_by text not null,
  created_at timestamptz not null default now(),
  foreign key (account_id, entity_id) references public.accounts (id, entity_id) on delete cascade
);
create index standing_rules_entity_idx on public.standing_rules (entity_id) where is_active;

create table public.hold_items (
  id uuid primary key default gen_random_uuid(),
  entity_id uuid not null,
  account_id uuid not null,
  period text not null,
  statement_line_id uuid,
  qbo_transaction_id uuid,
  txn_date date not null,
  amount_cents bigint not null,
  bank_description text not null,
  qbo_memo text,
  suggested_category text,
  suggested_event text,
  suggested_bucket text,
  suggested_payee text,
  suggested_memo text,
  confidence text not null default 'low' check (confidence in ('high', 'medium', 'low')),
  evidence_type text not null default 'none'
    check (evidence_type in ('standing_rule', 'document', 'qbo_memo', 'payee_only', 'none')),
  citation text,
  hold_reason text,
  draft_question text,
  guardrail_flags text[] not null default '{}',
  group_key text not null default '',
  source text not null default 'rules' check (source in ('claude', 'rules', 'manual')),
  model text,
  status text not null default 'open'
    check (status in ('open', 'approved', 'client_question', 'internal_question', 'batched', 'posted', 'dismissed')),
  decided_category text,
  decided_event text,
  decided_bucket text,
  decided_payee text,
  decided_memo text,
  decided_splits jsonb,
  decided_by text,
  decided_at timestamptz,
  matched_rule_id uuid references public.standing_rules (id) on delete set null,
  created_at timestamptz not null default now(),
  foreign key (account_id, entity_id) references public.accounts (id, entity_id) on delete cascade,
  foreign key (statement_line_id, entity_id) references public.statement_lines (id, entity_id) on delete cascade,
  unique (id, entity_id),
  -- No guessing: payee-only evidence can never be high confidence,
  -- and a line with no evidence at all is always low confidence.
  constraint payee_only_never_high check (evidence_type <> 'payee_only' or confidence <> 'high'),
  constraint no_evidence_is_low check (evidence_type <> 'none' or confidence = 'low'),
  -- An approved line must carry a category and the CPA who approved it.
  constraint approved_needs_decision
    check (status not in ('approved', 'batched', 'posted') or (decided_category is not null and decided_by is not null))
);
create index hold_items_entity_status_idx on public.hold_items (entity_id, status);
create index hold_items_account_period_idx on public.hold_items (account_id, period);
create unique index hold_items_one_per_line on public.hold_items (statement_line_id) where statement_line_id is not null;

alter table public.standing_rules
  add constraint standing_rules_created_from_hold_fk
  foreign key (created_from_hold_id) references public.hold_items (id) on delete set null;

-- ------------------------------------------------------------------ Claude for Chrome bridge

create table public.qbo_action_batches (
  id uuid primary key default gen_random_uuid(),
  entity_id uuid not null,
  account_id uuid not null,
  period text not null,
  batch_no integer not null,
  status text not null default 'draft' check (status in ('draft', 'approved', 'in_progress', 'verified', 'failed')),
  control_count integer not null default 0,
  control_sum_cents bigint not null default 0,
  approved_by text,
  approved_at timestamptz,
  started_at timestamptz,
  verified_at timestamptz,
  verified_by text,
  verification_note text,
  verification_document_id uuid references public.documents (id) on delete set null,
  created_at timestamptz not null default now(),
  foreign key (account_id, entity_id) references public.accounts (id, entity_id) on delete cascade,
  unique (id, entity_id),
  -- CPA-only gate: a batch cannot leave draft without a named approver.
  constraint batch_needs_approver check (status = 'draft' or (approved_by is not null and approved_at is not null))
);
create index qbo_action_batches_entity_idx on public.qbo_action_batches (entity_id, period);

create table public.qbo_action_items (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null,
  entity_id uuid not null,
  hold_item_id uuid,
  statement_line_id uuid,
  seq integer not null,
  match_date date not null,
  match_amount_cents bigint not null,
  match_description text not null,
  target_category text not null,
  memo text not null default '',
  payee_blank boolean not null default true,
  payee text,
  splits jsonb,
  status text not null default 'pending' check (status in ('pending', 'done', 'skipped', 'mismatch')),
  note text,
  foreign key (batch_id, entity_id) references public.qbo_action_batches (id, entity_id) on delete cascade,
  foreign key (hold_item_id, entity_id) references public.hold_items (id, entity_id) on delete set null (hold_item_id),
  unique (batch_id, seq)
);

-- ------------------------------------------------------------------ open items

create table public.question_exports (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references public.clients (id) on delete cascade,
  file_name text not null,
  question_ids uuid[] not null default '{}',
  document_id uuid references public.documents (id) on delete set null,
  sent_at timestamptz,
  sent_to text[] not null default '{}',
  created_by text not null,
  created_at timestamptz not null default now()
);

create table public.open_questions (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null,
  entity_id uuid not null,
  audience text not null check (audience in ('client', 'internal')),
  category text not null default 'other'
    check (category in ('bank_deposits', 'card_bank_charges', 'settlements', 'personal_owner',
                        'transfers_intercompany', 'tax_withholding', 'documents_needed', 'other')),
  question_no integer not null,
  question_text text not null,
  internal_context text,
  hold_item_ids uuid[] not null default '{}',
  amount_cents bigint,
  period text,
  status text not null default 'draft' check (status in ('draft', 'open', 'answered', 'superseded', 'closed')),
  first_sent_at timestamptz,
  last_sent_at timestamptz,
  times_sent integer not null default 0,
  last_export_id uuid references public.question_exports (id) on delete set null,
  client_answer text,
  answered_at timestamptz,
  answer_source text check (answer_source is null or answer_source in ('excel_import', 'manual', 'email')),
  superseded_by uuid references public.open_questions (id) on delete set null,
  created_by text not null,
  created_at timestamptz not null default now(),
  foreign key (entity_id, client_id) references public.entities (id, client_id) on delete cascade,
  unique (client_id, question_no),
  -- Internal CPA notes can never be marked as sent to a client.
  constraint internal_never_sent check (audience = 'client' or (first_sent_at is null and times_sent = 0))
);
create index open_questions_client_status_idx on public.open_questions (client_id, audience, status);

-- ------------------------------------------------------------------ music & touring

create table public.show_settlements (
  id uuid primary key default gen_random_uuid(),
  entity_id uuid not null references public.entities (id) on delete cascade,
  show_date date not null,
  venue text not null,
  city text not null default '',
  region text not null default '',
  promoter text,
  currency text not null default 'USD',
  gross_guarantee_cents bigint not null default 0,
  overage_cents bigint not null default 0,
  deductions jsonb not null default '[]'::jsonb,
  net_per_settlement_cents bigint not null default 0,
  expected_account_id uuid,
  matched_statement_line_id uuid,
  matched_deposit_cents bigint,
  variance_cents bigint,
  status text not null default 'awaiting_settlement'
    check (status in ('awaiting_settlement', 'awaiting_deposit', 'matched', 'variance', 'resolved')),
  document_id uuid references public.documents (id) on delete set null,
  notes text,
  created_at timestamptz not null default now(),
  foreign key (expected_account_id, entity_id) references public.accounts (id, entity_id) on delete set null (expected_account_id),
  foreign key (matched_statement_line_id, entity_id) references public.statement_lines (id, entity_id) on delete set null (matched_statement_line_id),
  -- "Matched" means the deposit ties to the settlement to the cent.
  constraint matched_means_zero_variance check (status <> 'matched' or variance_cents = 0)
);

create table public.withholding_items (
  id uuid primary key default gen_random_uuid(),
  entity_id uuid not null references public.entities (id) on delete cascade,
  settlement_id uuid references public.show_settlements (id) on delete set null,
  jurisdiction text not null,
  form text not null default '',
  tax_year integer not null,
  show_date date,
  payer text not null default '',
  gross_cents bigint not null default 0,
  withheld_cents bigint not null check (withheld_cents >= 0),
  certificate_status text not null default 'not_requested'
    check (certificate_status in ('not_requested', 'requested', 'received', 'applied_to_return')),
  requested_on date,
  received_on date,
  applied_on date,
  certificate_document_id uuid references public.documents (id) on delete set null,
  notes text,
  created_at timestamptz not null default now()
);

create table public.intercompany_pairs (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null,
  period text not null,
  from_entity_id uuid not null,
  to_entity_id uuid not null,
  from_account_id uuid not null,
  to_account_id uuid not null,
  from_statement_line_id uuid,
  to_statement_line_id uuid,
  txn_date date not null,
  amount_cents bigint not null check (amount_cents > 0),
  kind text not null default 'transfer' check (kind in ('transfer', 'card_payment', 'paid_on_behalf')),
  status text not null default 'suggested' check (status in ('suggested', 'confirmed', 'rejected')),
  detected_by text not null default 'auto' check (detected_by in ('auto', 'manual')),
  note text,
  created_at timestamptz not null default now(),
  -- Both sides must be entities of the same client, and must be different entities.
  foreign key (from_entity_id, client_id) references public.entities (id, client_id) on delete cascade,
  foreign key (to_entity_id, client_id) references public.entities (id, client_id) on delete cascade,
  foreign key (from_account_id, from_entity_id) references public.accounts (id, entity_id) on delete cascade,
  foreign key (to_account_id, to_entity_id) references public.accounts (id, entity_id) on delete cascade,
  check (from_entity_id <> to_entity_id)
);

create table public.loan_schedules (
  id uuid primary key default gen_random_uuid(),
  entity_id uuid not null references public.entities (id) on delete cascade,
  name text not null,
  lender text not null default '',
  original_principal_cents bigint not null,
  annual_rate_bps integer not null,
  term_months integer not null,
  first_payment_date date not null,
  payment_cents bigint not null,
  liability_account text not null,
  interest_account text not null,
  payment_account_id uuid,
  match_pattern text not null default '',
  notes text,
  created_at timestamptz not null default now(),
  unique (id, entity_id),
  foreign key (payment_account_id, entity_id) references public.accounts (id, entity_id) on delete set null (payment_account_id)
);

create table public.loan_payments (
  id uuid primary key default gen_random_uuid(),
  loan_id uuid not null,
  entity_id uuid not null,
  seq integer not null,
  due_date date not null,
  payment_cents bigint not null,
  principal_cents bigint not null,
  interest_cents bigint not null,
  balance_after_cents bigint not null,
  qbo_row_ref text,
  qbo_principal_cents bigint,
  qbo_interest_cents bigint,
  status text not null default 'scheduled' check (status in ('scheduled', 'matched', 'split_mismatch', 'missing')),
  foreign key (loan_id, entity_id) references public.loan_schedules (id, entity_id) on delete cascade,
  unique (loan_id, seq),
  check (principal_cents + interest_cents = payment_cents)
);

-- ------------------------------------------------------------------ adjustments, drafts, reports

create table public.proposed_adjustments (
  id uuid primary key default gen_random_uuid(),
  entity_id uuid not null references public.entities (id) on delete cascade,
  period text not null,
  qbo_row_ref text,
  txn_date date,
  description text not null,
  from_account text not null,
  to_account text not null,
  amount_cents bigint not null,
  reason text not null,
  source text not null default 'manual' check (source in ('tieout', 'guardrail', 'loan', 'client_answer', 'manual')),
  status text not null default 'proposed' check (status in ('proposed', 'approved', 'posted', 'rejected')),
  decided_by text,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  constraint adjustment_decision_needs_cpa check (status = 'proposed' or decided_by is not null)
);

create table public.draft_snapshots (
  id uuid primary key default gen_random_uuid(),
  entity_id uuid not null references public.entities (id) on delete cascade,
  period text not null,
  draft_no integer not null,
  label text not null default '',
  line_count integer not null default 0,
  totals jsonb not null default '{}'::jsonb,
  created_by text not null,
  created_at timestamptz not null default now(),
  unique (entity_id, period, draft_no),
  unique (id, entity_id)
);

create table public.draft_snapshot_lines (
  id uuid primary key default gen_random_uuid(),
  snapshot_id uuid not null,
  entity_id uuid not null,
  line_key text not null,
  txn_date date not null,
  description text not null,
  amount_cents bigint not null,
  category text not null,
  bucket text not null default '',
  foreign key (snapshot_id, entity_id) references public.draft_snapshots (id, entity_id) on delete cascade
);
create index draft_snapshot_lines_snapshot_idx on public.draft_snapshot_lines (snapshot_id);

create table public.change_logs (
  id uuid primary key default gen_random_uuid(),
  entity_id uuid not null,
  period text not null,
  from_snapshot_id uuid not null,
  to_snapshot_id uuid not null,
  line_key text not null,
  txn_date date not null,
  description text not null,
  amount_cents bigint not null,
  old_category text not null,
  new_category text not null,
  old_bucket text not null default '',
  new_bucket text not null default '',
  created_at timestamptz not null default now(),
  foreign key (from_snapshot_id, entity_id) references public.draft_snapshots (id, entity_id) on delete cascade,
  foreign key (to_snapshot_id, entity_id) references public.draft_snapshots (id, entity_id) on delete cascade
);

create table public.report_lines (
  id uuid primary key default gen_random_uuid(),
  entity_id uuid not null references public.entities (id) on delete cascade,
  period text not null,
  report text not null check (report in ('pnl', 'balance_sheet')),
  section text not null,
  account_name text not null,
  amount_cents bigint not null default 0,
  ytd_cents bigint,
  project text,
  is_intercompany boolean not null default false,
  sort_order integer not null default 0,
  document_id uuid references public.documents (id) on delete set null
);
create index report_lines_entity_period_idx on public.report_lines (entity_id, period, report);

create table public.email_logs (
  id uuid primary key default gen_random_uuid(),
  client_id uuid references public.clients (id) on delete set null,
  kind text not null check (kind in ('open_items', 'package', 'digest')),
  to_emails text[] not null default '{}',
  cc_emails text[] not null default '{}',
  subject text not null,
  body text not null,
  attachment_names text[] not null default '{}',
  provider text not null check (provider in ('resend', 'simulated')),
  provider_message_id text,
  status text not null check (status in ('sent', 'simulated', 'failed')),
  error text,
  -- Every client email names the CPA who clicked approve.
  approved_by text not null check (length(approved_by) > 0),
  sent_at timestamptz not null default now()
);

create table public.financial_packages (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references public.clients (id) on delete cascade,
  entity_id uuid,
  scope text not null default 'entity' check (scope in ('entity', 'combined')),
  period text not null,
  status text not null default 'draft' check (status in ('draft', 'sent')),
  commentary text[] not null default '{}',
  commentary_source text not null default 'rules' check (commentary_source in ('claude', 'rules', 'manual')),
  sections jsonb not null default '{}'::jsonb,
  to_emails text[] not null default '{}',
  cc_emails text[] not null default '{}',
  subject text not null default '',
  body text not null default '',
  approved_by text,
  sent_at timestamptz,
  email_log_id uuid references public.email_logs (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (entity_id, client_id) references public.entities (id, client_id) on delete cascade,
  check ((scope = 'entity' and entity_id is not null) or (scope = 'combined' and entity_id is null)),
  constraint sent_package_needs_approval check (status <> 'sent' or (approved_by is not null and sent_at is not null))
);
create unique index financial_packages_one_per_scope
  on public.financial_packages (client_id, coalesce(entity_id, '00000000-0000-0000-0000-000000000000'::uuid), period);

-- ------------------------------------------------------------------ audit, usage, jobs, calendar

create table public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  actor text not null,
  action text not null,
  subject_type text not null,
  subject_id uuid,
  client_id uuid,
  entity_id uuid,
  summary text not null,
  detail jsonb,
  created_at timestamptz not null default now()
);
create index audit_logs_created_idx on public.audit_logs (created_at desc);
create index audit_logs_entity_idx on public.audit_logs (entity_id, created_at desc);

create table public.llm_usage (
  id uuid primary key default gen_random_uuid(),
  client_id uuid,
  entity_id uuid,
  period text,
  task text not null check (task in ('extract', 'categorize', 'tieout_explain', 'question', 'commentary')),
  model text not null,
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  cache_read_tokens integer not null default 0,
  cache_write_tokens integer not null default 0,
  cost_micros bigint not null default 0,
  job_id uuid,
  created_at timestamptz not null default now()
);
create index llm_usage_client_period_idx on public.llm_usage (client_id, period);

create table public.jobs (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('parse_document', 'categorize')),
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed')),
  entity_id uuid not null references public.entities (id) on delete cascade,
  account_id uuid,
  period text,
  document_id uuid references public.documents (id) on delete cascade,
  total integer not null default 0,
  done integer not null default 0,
  attempts integer not null default 0,
  error text,
  cursor jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.calendar_events (
  id uuid primary key default gen_random_uuid(),
  client_id uuid references public.clients (id) on delete cascade,
  entity_id uuid references public.entities (id) on delete cascade,
  title text not null,
  event_date date not null,
  kind text not null default 'custom' check (kind in ('tax', 'reporting', 'custom')),
  recurrence text not null default 'none' check (recurrence in ('none', 'monthly', 'quarterly', 'annual')),
  notes text,
  created_at timestamptz not null default now()
);
