# Deploying ZEMA Close

This guide takes the app from this repository to a private, signed-in deployment: Vercel for hosting, Supabase for the database, sign-in and private file storage, the Claude API for extraction and suggestions, and Resend for email. Plan on about 45 minutes.

Contents

1. What you need
2. Try it locally first (demo mode)
3. Supabase: database, sign-in, storage
4. Claude API key
5. Email provider (Resend)
6. Vercel: hosting, secrets, scheduled digest
7. First sign-in checklist
8. Inviting and removing team members
9. Using the Runner with Claude for Chrome
10. Security notes
11. Troubleshooting

---

## 1. What you need

| Service | Used for | Required |
| --- | --- | --- |
| Vercel | Hosting, HTTPS, environment secrets, daily cron | Yes |
| Supabase | Postgres with row-level security, invite-only sign-in, private storage | Yes |
| Anthropic Console | Claude API key for PDF extraction, suggestions, commentary | Recommended |
| Resend | Sending client emails and the digest after your approval click | Recommended |
| Claude for Chrome | Executing approved batches and reconciliations inside QBO | Yes, for posting |

Without a Claude API key the app still works on its rules engine: CSV uploads, tie-outs, holds, batches, exports and packages all run, but PDF statements are not read and no AI suggestions or commentary are drafted. Without Resend, emails are recorded as "simulated" and nothing leaves the app.

## 2. Try it locally first (demo mode)

```bash
npm install
npm run dev
```

Open http://localhost:3000. With no Supabase variables set, local development starts in demo mode: fictional seeded clients, no sign-in, data stored in `.data/demo-db.json`. Delete that file (or use Settings, Reset demo data) to start over.

Sample upload files are in `samples/` (regenerate with `npm run samples`).

Demo mode is for exploring only. Never set `DEMO_MODE=true` on a deployment that will hold client data: it has no sign-in.

## 3. Supabase: database, sign-in, storage

### 3.1 Create the project

1. In the Supabase dashboard create a new project. Pick a region close to you and save the database password in your password manager.
2. Under Project Settings, API, copy the Project URL and the publishable key (older projects call it the anon key). Copy the secret key (older projects: service role key) too. The secret key is server only.

### 3.2 Create the tables, policies and storage bucket

From this repository:

```bash
npx supabase login
npx supabase link --project-ref YOUR_PROJECT_REF
npx supabase db push
```

`db push` applies the six migrations in `supabase/migrations/`. All six are needed:

- `..._schema.sql`: all tables and the database rules (for example, a reconciliation can only be marked verified at $0.00 unexplained).
- `..._rls.sql`: row-level security. Anonymous visitors get nothing. Signed-in users get access only if they are active and on the allowlist. Audit and email logs are append-only.
- `..._storage.sql`: the private `documents` bucket and its policies.
- `..._staged_uploads.sql`: lets each user remove only their own files in transit (the `incoming/` folder uploads pass through). Deleting a filed document stays principal-only.
- `..._system_check.sql`: lets the system check record its test calls and test email under their own names.
- `..._single_settings_strict_verified.sql`: keeps the practice settings to one row, and refuses to mark a month verified when its tie-out was never run.

If you pushed an earlier version of this repository before, run `npx supabase db push` again: it applies only the migrations that are new.

No terminal? The same result without one: in the Supabase dashboard open SQL Editor and, for each of the six files in `supabase/migrations/` in name order, paste the whole file into a new query and click Run. Each should finish with "Success. No rows returned". Run each file once. If you set the database up this way, apply any later migration the same way, not with `db push`, which keeps its own record of what it has applied.

Do not load `supabase/seed.sql` into production. It is the fictional demo dataset, used by `npx supabase db reset` for local testing only.

### 3.3 Sign-in settings

In the Supabase dashboard, under Authentication:

1. Sign In / Providers: turn off "Allow new users to sign up". Keep Email enabled. (The database also blocks any sign-up that is not on the allowlist, so this is a second lock.)
2. URL Configuration: set Site URL to your production address (for example `https://close.yourfirm.com`) and add `https://close.yourfirm.com/auth/confirm` to Redirect URLs.
3. Emails, Magic Link template (recommended): put the 6-digit code in the email, so a person can sign in on any device by typing it. Use a body such as:

   ```html
   <p>Your ZEMA Close sign-in code is <strong>{{ .Token }}</strong></p>
   <p>Or open this link on the same device:
   <a href="{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=email">Sign in</a></p>
   ```

   If you leave Supabase's standard template in place, sign-in still works: the email carries a link instead of a code, and the link signs the person in when it is opened in the same browser that asked for it. The Password tab works either way.

4. For production volume, connect your own SMTP sender under Authentication, Emails, SMTP Settings (Resend works). The built-in Supabase sender is rate limited.

### 3.4 Add yourself as the principal

Run this in the SQL Editor with your own details:

```sql
insert into public.allowed_emails (email, role, full_name)
values ('you@yourfirm.com', 'principal', 'Your Name');
```

Then, under Authentication, Users, choose Add user, Create new user. Enter the same email, set a strong password, and tick "Auto Confirm User". The database creates your profile automatically from the allowlist row.

You can now sign in with either the emailed code or the password.

## 4. Claude API key

1. In the Anthropic Console create an API key for this app only and set a monthly spend limit that suits you.
2. You will add it to Vercel as `ANTHROPIC_API_KEY` in step 6. It is read only on the server and never reaches the browser.

What the app uses it for, and with which model tier:

| Task | Tier |
| --- | --- |
| Reading PDF statements into rows, supporting-document facts, bulk classification | Fast (`claude-sonnet-5-5`) |
| Variance leads, settlement extraction, monthly commentary | Deep (`claude-opus-5-5`) |

Each entity's chart of accounts and standing rules are sent as a cached prompt block, so repeat calls for the same entity cost much less. Token use and cost per client and month are shown under Settings, Claude usage.

To use different models, set `ANTHROPIC_FAST_MODEL` and `ANTHROPIC_DEEP_MODEL`.

## 5. Email provider (Resend)

1. Create a Resend account and verify your sending domain (add the DNS records it shows).
2. Create an API key with sending access.
3. In step 6 set `RESEND_API_KEY` and `EMAIL_FROM`, for example `Zema Finance <close@yourfirm.com>`. The address must be on the verified domain.

Every client email (open items, monthly package) is sent only after you click the approval button in the app, and each send is logged with timestamp and recipients. The digest goes only to the practice address set under Settings.

## 6. Vercel: hosting, secrets, scheduled digest

1. In Vercel choose Add New, Project, and import this GitHub repository. The framework is detected as Next.js. No build settings need changing.
2. Before the first deploy, add these Environment Variables (Production, and Preview if you use previews):

   | Name | Value |
   | --- | --- |
   | `NEXT_PUBLIC_SUPABASE_URL` | Supabase Project URL |
   | `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Supabase publishable (anon) key |
   | `SUPABASE_SECRET_KEY` | Supabase secret (service role) key. Mark as Sensitive |
   | `ANTHROPIC_API_KEY` | Claude API key. Mark as Sensitive |
   | `RESEND_API_KEY` | Resend API key. Mark as Sensitive |
   | `EMAIL_FROM` | `Zema Finance <close@yourfirm.com>` |
   | `CRON_SECRET` | A long random string (for example from `openssl rand -hex 32`). Mark as Sensitive |
   | `NEXT_PUBLIC_APP_URL` | Your production address, for example `https://close.yourfirm.com` |
   | `ZEMA_ALLOWED_EMAILS` | Optional second allowlist, for example `@yourfirm.com` |
   | `NEXT_PUBLIC_MAX_UPLOAD_MB` | Optional, and rarely needed. Sign-in mode accepts files up to 20 MB, because the browser sends them straight to private storage. This setting is the limit for files that go through the app instead (demo mode, or the fallback when storage cannot be reached): 1 to 10 MB, default 4 on Vercel and 10 elsewhere |

   Do not set `DEMO_MODE` in production.

3. Deploy. Then add your custom domain under Settings, Domains. HTTPS is automatic.
4. Scheduled digest: `vercel.json` already schedules `/api/cron/digest` once a day at 12:00 UTC. Vercel sends `CRON_SECRET` as a bearer token and the route rejects any request without it. Whether an email goes out is decided by the digest setting in the app (off, daily, or weekly on Mondays).
5. Optional extra lock: under Settings, Deployment Protection, turn on Vercel Authentication for preview deployments so preview URLs are private too.

If the Supabase variables are missing, the deployment fails closed: it shows a setup page and serves no data.

## 7. First sign-in checklist

1. Sign in. The dashboard is empty because production starts with no clients.
2. Settings: confirm practice name, timezone, digest address and frequency, and save. The first time, the digest address is filled in from your sign-in address: change it if the digest should go somewhere else.
3. Settings, System check: click Run checks. It makes one live test of the database, file storage, both Claude models, the email provider and the digest schedule on this deployment, and says in plain words what is working, what is skipped and what to fix. Then click Send test email: one short message goes to your digest address and nowhere else. Both are recorded in the audit log. Run it again any time you change a key.
4. Clients: add a client, its entities (set QBO company name, basis, posting rules, and mark any Excluded / Non-LLC entity), and each bank and card account with its last 4 digits and statement close day. Only the last 4 digits are ever stored.
5. Document Vault: for each entity upload the QBO Account List (this loads the chart of accounts), then for each account and month the bank or card statement and the QBO register export (Transaction Detail by Account). For a register, enter the feed cutoff date (the date through which QBO's register is complete) or leave it blank to use the latest date in the export. For the monthly package, upload the QBO Profit and Loss and Balance Sheet exports for the month.
6. Tie-Out: run the tie-out and read the proof strip.
7. Hold Queue: classify and approve. Then Runner: create and approve batches.

## 8. Inviting and removing team members

To invite someone:

1. Add them to the allowlist:

   ```sql
   insert into public.allowed_emails (email, role, full_name)
   values ('teammate@yourfirm.com', 'staff', 'Teammate Name');
   ```

2. In Supabase, Authentication, Users, choose Add user, Send invitation (or Create new user with Auto Confirm). The invitation link signs them in. After that they sign in from the Email code tab, with the code or link in the email, so they never need a password.

To remove someone, deactivate the profile and remove the allowlist row. Access stops immediately because every policy checks the active flag:

```sql
update public.users set is_active = false where email = 'teammate@yourfirm.com';
delete from public.allowed_emails where email = 'teammate@yourfirm.com';
```

Roles: `principal` can also delete stored source documents and manage the allowlist. `staff` can do everything else. Every approval is recorded under the name of the person who clicked.

## 9. Using the Runner with Claude for Chrome

QBO's API cannot categorize bank-feed lines or finish a reconciliation, so those clicks happen in your own browser with the Claude for Chrome extension. ZEMA Close prepares exact instructions and checks the result. The app itself never touches QBO.

Setup, once:

1. Install the Claude for Chrome extension and sign in to it.
2. Sign in to QuickBooks Online in the same Chrome profile and open the correct company.

For each batch:

1. In ZEMA Close, approve holds in the Hold Queue. Open Runner and choose Create batches for the account. Batches hold 5 to 10 lines for one QBO company and one account.
2. Open a batch and click Approve batch. Nothing can be run before this click.
3. Put two tabs side by side: the batch page in ZEMA Close and QBO at Transactions, Bank transactions, For Review, on the same account.
4. Click Copy Claude for Chrome Prompt, open the Claude for Chrome side panel on the QBO tab, paste and send. The prompt lists every line with its exact date, amount, target category and structured memo, the blank-payee rule, and the hard stops: never delete or exclude, never touch bank rules, stop if any amount or date does not match.
5. Set the batch to In Progress while it runs. Watch the first line of every batch.
6. When Claude for Chrome finishes it prints a run report with the count and sum it posted. Paste that report into the batch page. The app compares it with the batch control totals line by line. Mark Verified in QBO is enabled only when count and sum agree exactly. If a line was not found or did not match, the batch is not verified and the app shows which line to look at.

Tip: Claude for Chrome can also read the batch page directly. Every row carries `data-batch-id`, `data-qbo-company`, `data-account`, `data-match-date`, `data-match-amount`, `data-target-category` and `data-memo`. Export Batch JSON gives the same data as a file.

For each reconciliation:

1. When an account shows $0.00 unexplained, no pending holds and no unverified batches, its Reconciliation Execution Card on the Runner page becomes Ready.
2. Click Copy reconciliation prompt and paste it into Claude for Chrome on QBO's Reconcile screen. It carries the statement ending date, ending balance and the expected number of cleared transactions, and one rule: finish only when Difference is exactly $0.00 with zero adjustments. If it is not $0.00, Claude for Chrome stops and reports the difference.
3. Back in ZEMA Close, type the Difference QBO showed. Only $0.00 can be marked Verified in QBO. Add a note or a screenshot of the finished reconciliation for the file.

After verification the app stores a fingerprint of the reconciled register and a private snapshot of its rows. If someone later changes a closed month in QBO, the next upload of that month's register raises a closed-period drift alert that lists the rows that changed, each as reconciled value to current value. The same check can be run from the Tie-Out page with "Check closed months for changes".

## 10. Security notes

- No public pages. Every request passes the sign-in gate in `src/proxy.ts`, and every page, action and route handler checks the session again.
- Row-level security is on for every table. The publishable key in the browser can read nothing without an allowlisted, active session.
- Bank PDFs and other source files live in a private bucket with no public URLs, encrypted at rest by Supabase. Downloads go through the signed-in app.
- Only last-4 identifiers are stored or shown. Client-facing workbooks, emails and PDFs pass through a redaction step that masks any long digit run.
- Secrets live only in Vercel environment variables. `ANTHROPIC_API_KEY`, `RESEND_API_KEY`, `SUPABASE_SECRET_KEY` and `CRON_SECRET` are never sent to the browser.
- The secret Supabase key is used in one place: the scheduled digest, which has no signed-in user.
- Rotate a key by replacing the variable in Vercel and redeploying. Revoke the old key at the provider.
- Statement content is sent to the Claude API for extraction and classification. Review Anthropic's commercial data terms for your engagement letters. To keep a client's documents out of Claude entirely, upload CSV statements and work with the rules engine for that client.

## 11. Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| The site shows "ZEMA Close is not configured yet" | Supabase variables are missing in Vercel. Add them and redeploy. |
| "That did not work" at sign-in | The email is not on the allowlist, the user was not created in Supabase Auth, or the profile is inactive. See sections 3.4 and 8. |
| The sign-in email has a link but no code | The Magic Link template has no `{{ .Token }}`. Open the link in the same browser that asked for it, or add the code to the template. See section 3.3. |
| "That sign-in link has expired" | The link was already used, is over an hour old, or was opened in a different browser or device than the one that asked for it. Request a new one. Check that Site URL in Supabase is your production address. |
| No sign-in email arrives | The address is not invited (the page shows the same message either way), or the built-in Supabase sender is rate limited. See sections 3.3 and 8. |
| PDF statement stays "pending" | No Claude API key. Add `ANTHROPIC_API_KEY`, or upload the bank's CSV, or enter the statement balances by hand in the Vault. |
| An upload is refused as too large | The limit is 20 MB per file. The browser sends each file straight to private storage, so Vercel's request size limit does not apply. Split a larger PDF, export a shorter date range, or upload the bank's CSV. Demo mode sends files through the app: 4 MB on Vercel, 10 MB elsewhere. |
| A file over 4 MB "could not be sent to storage" | The browser could not reach Supabase Storage with your session. Sign out and in again. If it persists, run `npx supabase db push` to make sure all six migrations are applied, and check that `NEXT_PUBLIC_SUPABASE_URL` and the publishable key are set for the Production environment. |
| Not sure whether Claude, email or storage is working | Settings, System check, Run checks. Each line says what was tested and what to fix. |
| Emails show as "simulated" | `RESEND_API_KEY` or `EMAIL_FROM` is missing, or the sending domain is not verified in Resend. |
| Digest never arrives | Check `CRON_SECRET` is set, the digest frequency in Settings is not Off, and a digest address is entered. The Vercel project's Cron Jobs tab shows each run. |
| A reconciliation cannot be marked verified | Unexplained is not $0.00, or the Difference typed from QBO is not $0.00. The app does not allow a plug. Use the tie-out waterfall to find the item. |
