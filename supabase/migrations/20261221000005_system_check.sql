-- System check (Settings page).
--
-- The check makes one small test call on each Claude tier and can send one test
-- email to the practice's own digest address. Both are recorded under their own
-- names, so a test never shows up as document extraction in Claude usage or as a
-- digest in the email log.

alter table public.llm_usage drop constraint llm_usage_task_check;
alter table public.llm_usage add constraint llm_usage_task_check
  check (task in ('extract', 'categorize', 'tieout_explain', 'question', 'commentary', 'system_check'));

alter table public.email_logs drop constraint email_logs_kind_check;
alter table public.email_logs add constraint email_logs_kind_check
  check (kind in ('open_items', 'package', 'digest', 'test'));
