-- ZEMA Close: two rules the first run on a real database showed were looser than the app.

-- One practice, one settings row. Two first requests arriving at the same moment can no longer
-- create two rows: the second insert is refused and the app reads the row that exists.
create unique index app_settings_one_row on public.app_settings ((true));

-- A month whose tie-out was never run has no unexplained amount on file, so it cannot be
-- marked verified either. Before this, a missing amount counted as zero.
alter table public.account_periods drop constraint recon_verified_requires_zero;
alter table public.account_periods add constraint recon_verified_requires_zero
  check (recon_status <> 'verified' or (unexplained_cents is not null and unexplained_cents = 0));
