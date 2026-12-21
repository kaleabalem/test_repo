-- Row-Level Security.
--
-- This is a single-tenant internal tool: every active ZEMA user may work on every
-- client. The security boundary is "is this an allowlisted, active ZEMA user",
-- enforced in the database so that no route can bypass it.
--
--   * anon gets nothing, on any table.
--   * authenticated users get access only if they have an active row in public.users.
--   * A row in public.users can only be created for an email in public.allowed_emails.
--   * Audit and email logs are append-only: nobody can update or delete them.

-- ------------------------------------------------------------------ helpers

create or replace function public.is_zema_user()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.users u
    where u.id = (select auth.uid()) and u.is_active
  );
$$;

create or replace function public.is_zema_principal()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.users u
    where u.id = (select auth.uid()) and u.is_active and u.role = 'principal'
  );
$$;

revoke all on function public.is_zema_user() from public, anon;
revoke all on function public.is_zema_principal() from public, anon;
grant execute on function public.is_zema_user() to authenticated;
grant execute on function public.is_zema_principal() to authenticated;

-- Sign-ups are blocked unless the email is on the allowlist. This holds even if
-- "enable sign-ups" is accidentally switched on in the Supabase dashboard.
create or replace function public.enforce_allowlist()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.allowed_emails a where a.email = lower(new.email)) then
    raise exception 'This email is not on the ZEMA allowlist.' using errcode = '42501';
  end if;
  return new;
end;
$$;

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  allow public.allowed_emails%rowtype;
begin
  select * into allow from public.allowed_emails a where a.email = lower(new.email);
  if found then
    insert into public.users (id, email, full_name, role)
    values (
      new.id,
      lower(new.email),
      coalesce(allow.full_name, new.raw_user_meta_data ->> 'full_name', split_part(new.email, '@', 1)),
      allow.role
    )
    on conflict (id) do nothing;
  end if;
  return new;
end;
$$;

revoke all on function public.enforce_allowlist() from public, anon, authenticated;
revoke all on function public.handle_new_user() from public, anon, authenticated;

create trigger enforce_allowlist_before_signup
  before insert on auth.users
  for each row execute function public.enforce_allowlist();

create trigger create_zema_user_after_signup
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ------------------------------------------------------------------ enable RLS everywhere

do $$
declare
  t text;
begin
  for t in
    select tablename from pg_tables where schemaname = 'public'
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('revoke all on public.%I from anon', t);
  end loop;
end;
$$;

-- ------------------------------------------------------------------ standard working tables
-- Full read/write for active ZEMA users.

do $$
declare
  t text;
begin
  foreach t in array array[
    'clients', 'entities', 'accounts', 'coa_accounts', 'close_periods', 'account_periods',
    'documents', 'statement_lines', 'qbo_transactions', 'reconciliation_matches', 'hygiene_alerts',
    'standing_rules', 'hold_items', 'qbo_action_batches', 'qbo_action_items',
    'open_questions', 'question_exports', 'show_settlements', 'withholding_items',
    'intercompany_pairs', 'loan_schedules', 'loan_payments', 'proposed_adjustments',
    'draft_snapshots', 'draft_snapshot_lines', 'change_logs', 'report_lines',
    'financial_packages', 'jobs', 'calendar_events', 'llm_usage'
  ]
  loop
    execute format(
      'create policy zema_select on public.%I for select to authenticated using ((select public.is_zema_user()))', t);
    execute format(
      'create policy zema_insert on public.%I for insert to authenticated with check ((select public.is_zema_user()))', t);
    execute format(
      'create policy zema_update on public.%I for update to authenticated using ((select public.is_zema_user())) with check ((select public.is_zema_user()))', t);
    execute format(
      'create policy zema_delete on public.%I for delete to authenticated using ((select public.is_zema_user()))', t);
  end loop;
end;
$$;

-- ------------------------------------------------------------------ append-only logs
-- Insert and read only. No update or delete policy exists, so both are denied.

create policy zema_select on public.audit_logs for select to authenticated using ((select public.is_zema_user()));
create policy zema_insert on public.audit_logs for insert to authenticated with check ((select public.is_zema_user()));
revoke update, delete, truncate on public.audit_logs from authenticated;

create policy zema_select on public.email_logs for select to authenticated using ((select public.is_zema_user()));
create policy zema_insert on public.email_logs for insert to authenticated with check ((select public.is_zema_user()));
revoke update, delete, truncate on public.email_logs from authenticated;

-- ------------------------------------------------------------------ users, allowlist, settings

-- Everyone on the team can see the team. Only principals manage it.
create policy zema_select on public.users for select to authenticated using ((select public.is_zema_user()));
create policy principal_update on public.users for update to authenticated
  using ((select public.is_zema_principal())) with check ((select public.is_zema_principal()));

create policy principal_all on public.allowed_emails for all to authenticated
  using ((select public.is_zema_principal())) with check ((select public.is_zema_principal()));

create policy zema_select on public.app_settings for select to authenticated using ((select public.is_zema_user()));
create policy principal_write on public.app_settings for update to authenticated
  using ((select public.is_zema_principal())) with check ((select public.is_zema_principal()));
create policy principal_insert on public.app_settings for insert to authenticated
  with check ((select public.is_zema_principal()));

-- ------------------------------------------------------------------ housekeeping triggers

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create trigger touch_account_periods before update on public.account_periods
  for each row execute function public.touch_updated_at();
create trigger touch_close_periods before update on public.close_periods
  for each row execute function public.touch_updated_at();
create trigger touch_financial_packages before update on public.financial_packages
  for each row execute function public.touch_updated_at();
create trigger touch_jobs before update on public.jobs
  for each row execute function public.touch_updated_at();
create trigger touch_app_settings before update on public.app_settings
  for each row execute function public.touch_updated_at();

-- A sent package is final: its recipients, timestamp and approver cannot be rewritten.
create or replace function public.freeze_sent_package()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.status = 'sent' and (
    new.status is distinct from old.status
    or new.sent_at is distinct from old.sent_at
    or new.approved_by is distinct from old.approved_by
    or new.to_emails is distinct from old.to_emails
    or new.cc_emails is distinct from old.cc_emails
  ) then
    raise exception 'A sent package cannot be modified. Create a revised package instead.';
  end if;
  return new;
end;
$$;

create trigger freeze_sent_package before update on public.financial_packages
  for each row execute function public.freeze_sent_package();
