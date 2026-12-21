# Design decisions

Why ZEMA Close is built the way it is. Part 1 covers the original ideas added beyond the brief. Part 2 covers how each guardrail is enforced. Part 3 covers architecture and stack choices. Part 4 lists known limits.

---

## Part 1. Original ideas

### 1. The proof strip

**Where:** Tie-Out workspace, top of every account and month.

**What:** One line that proves the reconciliation instead of asserting it:

```
Statement ending balance  minus  QBO balance  =  Difference
Difference  =  Explained by N cited items  +  Unexplained
```

It turns emerald only when Unexplained is exactly $0.00. Otherwise it is coral and shows the amount to the cent. Each term is clickable and jumps to the items behind it.

**Why:** A reconciliation is an identity, not a status. Showing the identity makes a plug impossible to hide: there is no field in which to type an adjustment, and the only way to reach $0.00 is for real, cited items to explain the difference. It also tells the CPA in two seconds whether an account needs attention, which a table of matches does not.

**How:** `buildWaterfall` in `src/lib/engine/tieout.ts` computes `unexplained = (statement ending balance - QBO balance) - explained items`. The database refuses `recon_status = 'verified'` unless `unexplained_cents` is 0.

### 2. Rule Radar with a backtest

**Where:** Standing Rules page, and the "Save as Standing Rule" toggle in the Hold Queue.

**What:** After the CPA approves the same kind of line a few times, Rule Radar proposes a standing rule. Before any rule is saved, the app replays it against that entity's history and shows how many past lines it would have matched and whether any of them were categorized differently.

**Why:** Standing rules are the biggest time saver in a monthly close and also the biggest silent risk: a pattern that is slightly too broad miscodes transactions for months. A backtest turns "this looks right" into evidence. The radar only proposes. A rule exists only after an explicit click.

**How:** `suggestRules` and `backtestRule` in `src/lib/engine/rules.ts`. Rules are scoped to one entity and never apply across entities.

### 3. Batch control totals and paste-back verification

**Where:** Runner, on every Claude for Chrome batch.

**What:** Each batch carries two control totals, the line count and the sum. The copied prompt requires Claude for Chrome to end with a short fixed-format run report that echoes both and lists each line as done, not found or mismatch. The CPA pastes that report back. The app parses it, marks each line, and enables "Mark Verified in QBO" only when the batch id, count and sum all agree with the batch.

**Why:** The app cannot see inside QBO, and a browser agent can skip a line or pick a neighbor. Control totals are the oldest check in batch accounting and fit this exactly: the handoff becomes verifiable without an API. It also replaces the tedious step of ticking lines by hand.

**How:** `buildChromePrompt`, `parseRunReport` and `verifyRunReport` in `src/lib/engine/chrome.ts`. Manual verification remains available and is labeled as manual.

### 4. Closed-period drift detector

**Where:** Document Vault (every QBO register upload), Tie-Out page ("Check closed months for changes") and hygiene alerts.

**What:** When a reconciliation is verified, the app stores a fingerprint of that month's QBO register and a snapshot of its rows. The fingerprint covers each row's reference, date, amount and category. Every register upload recomputes it for the entity's verified months, and the same check can be run by hand from Tie-Out. If a month differs, a critical alert names the account and month, says when it was verified, and gives the row count and net amount then and now. It then lists what changed, up to eight rows by QBO row reference: the amount, date or category as reconciled and as it is now, or that the row was voided, un-voided, added or removed. Any further rows are counted ("And 3 more."). The listed rows that are still on file are cited on the alert.

**Why:** The most common reason a beginning balance stops tying is that someone edited, deleted or re-dated a transaction in a month that was already reconciled. QBO does not announce this. Catching it at upload time points the CPA at the real cause, and the instruction is to restore the closed month, never to absorb the difference in the current one.

**How:** `fingerprintRegister`, `diffRegister` and `describeRegisterChanges` in `src/lib/engine/tieout.ts`, `checkDrift` in `src/lib/services/drift.ts`, called from the register upload in `src/lib/ingest/pipeline.ts`. `setReconStatus` in `src/lib/services/batches.ts` writes the fingerprint and, from the same rows, a JSON snapshot to file storage at `snapshots/<entity id>/<account period id>.json`. The snapshot keeps six fields per row (reference, date, amount, category, voided flag and the payee with identifiers masked) and no memo. A snapshot that cannot be stored does not block verification, and the audit entry records it. `checkDrift` uses a snapshot only when it reproduces the stored fingerprint. If the file is missing, unreadable or does not match, the alert gives counts and net only. The check only raises alerts. It never changes a balance, a match or a status.

### 5. Blocker-first Today view and command palette

**Where:** Home page and Cmd/Ctrl K everywhere.

**What:** The home page is not a dashboard of charts. It is an ordered list of what is blocking each close, each with one action: missing statement, tie-out not run, unexplained variance, holds pending, batch awaiting approval, reconciliation ready to execute, unanswered client item, package due. The same list is searchable from the command palette, with pages and clients.

**Why:** A practice with several artist clients does not need to see status. It needs to know the next thing to do and be one keystroke away from it. Blockers are derived from facts, so the list cannot go stale.

**How:** `buildBlockers` in `src/lib/engine/close.ts`.

### 6. Commentary that cannot invent a number

**Where:** Package builder.

**What:** Every dollar figure in the executive commentary must equal a figure that is in the package, to the cent or to the whole dollar. Claude's draft is checked before it is shown. If a bullet cites any other number, the whole draft is discarded and the rules-based commentary is used instead. While the CPA edits a bullet, the same check runs live and flags unverifiable figures in coral.

**Why:** Commentary is the part of a package a client actually reads, and it is where a language model is most likely to round, derive a percentage or misstate a total. Constraining it to the package's own figures keeps guardrail 3 intact in prose.

**How:** `figuresOf` and `checkBullet` in `src/lib/engine/commentary.ts`, used by `draftCommentary` in `src/lib/llm/commentary.ts`.

### 7. Evidence must be real

**Where:** Classification with Claude.

**What:** Claude may claim `document`, `qbo_memo` or `client_answer` evidence only by citing a reference the app supplied in that request. If it cites anything else, the claim is downgraded. Then every result, from Claude or from rules, passes through one function that applies the house rules: payee-only is never above low confidence, no support means `Unclassified / Hold` with a drafted question, and screening flags (stop threshold, label advance, possible intercompany, personal, tax) can never be dropped.

**Why:** "No guessing" has to hold even when the model is confident. Checking the citation against what was actually provided is cheap and removes the most dangerous failure: a plausible category with invented support.

**How:** `classifyBatchWithClaude` in `src/lib/llm/classify.ts`, `enforceGuardrails` in `src/lib/engine/classify.ts`.

### 8. Pre-approved lane, still one click

**Where:** Hold Queue.

**What:** The brief asks for auto-posting of same-day same-amount charges under $500. These lines are grouped into a "pre-approved lane" with an "Approve all" button instead of being posted silently.

**Why:** Guardrail 2 says nothing ever auto-posts. One click for the whole lane keeps the speed and keeps the gate.

**How:** `inPreApprovedLane` in `src/lib/engine/classify.ts`, driven by each entity's posting rules.

### 9. Answers flow back, approvals do not

**Where:** Open Items import.

**What:** When a client returns the workbook, answers are matched to questions by number and written onto the linked holds as cited evidence ("Client answer to item #12 on 12/14/2026"). The holds reopen in the queue with that evidence attached. They are not approved automatically.

**Why:** A client answer is support, not a decision. The CPA still decides the category and makes the click.

### 10. System check: prove the deployment on one click

**Where:** Settings, System check.

**What:** One button runs a live test of every connection on the deployment and reports each in plain words: the run mode and session, the database through the signed-in session, file storage (write, read back, compare, delete), both Claude models, the email provider, the digest schedule and the upload limit. The Claude test is a real call on each tier with a question that has a checkable answer (add two random amounts, copy a random token), so a reply that parses but is wrong counts as a failure. A second button sends one short test email to the practice's own digest address and nowhere else.

**Why:** Keys, policies and schedules are set once, by hand, in three different dashboards, and a mistake in any of them otherwise shows up weeks later as a PDF that stays unread or a digest that never arrives. The check turns "is it set up right" into a thirty second answer, on the real deployment, without touching client data.

**How:** `runSystemCheck` and `sendTestEmail` in `src/lib/services/system-check.ts`. The checks run in parallel, each with its own time limit, and one failure never stops the others. Both buttons are principal only and audited (`system.check`, `system.test_email`). The test email goes through `sendApprovedEmail`, the one email gate, and is refused if the digest address belongs to a client contact. Test calls and the test email are logged under their own names (`system_check`, `test`), so they never count as real work. Error text from a provider is scrubbed of every configured key before it is shown.

---

## Part 2. How each guardrail is enforced

| Guardrail | Enforcement |
| --- | --- |
| 1. Entity separation | Every row has `entity_id`. Queries are scoped through `loadWorkspace()`. Standing rules, batches, exports and packages are per entity. Cross-entity views exist only as intercompany pairs and the optional Combined View, which is the only place eliminations happen. Excluded entities and accounts are shown and never swept into closes or totals. |
| 2. CPA-only gates | The app has no QBO write path at all. Batches need an approval click before they can run (the database requires `approved_by` on any non-draft batch). Email goes through one function, `sendApprovedEmail`, which requires the approver's name and logs every send. Source data is never deleted from the UI: records are archived, deactivated, dismissed or superseded. Audit and email logs are append-only in the database. |
| 3. Never fabricate, net or plug | Variances are stored and shown to the cent. There is no adjustment input anywhere in the tie-out. The database blocks `verified` unless unexplained is 0 and blocks a settlement from being `matched` unless its variance is 0. A statement that does not foot is marked `needs_review` with the exact variance. Every figure carries a citation: statement line number, QBO row ref or document name. |
| 4. No guessing | `enforceGuardrails` is the single enforcement point. Payee-only is always `Low Confidence (Payee Only)`. No support is `Unclassified / Hold` plus a drafted question. The database rejects high confidence on payee-only evidence. Approving a payee-only or unsupported line requires the CPA to state the basis. |
| 5. Masking | Account numbers and EINs are stored as last 4 only (the schema has no column for a full number, and forms reject longer input). Anything that goes to a client (questions, workbooks, emails, packages) passes through `clientSafe`, which masks long digit runs. Bank description text is kept exactly as the bank wrote it, because the QBO memo carries it and QBO's own feed already shows it: a reference number the bank printed in a description stays visible inside the app and in QBO, and is masked on the way to a client. Source files live in a private bucket with no public URLs. |
| 6. Formatting | All workbooks are built by `buildWorkbook`: Arial, `#,##0.00_);(#,##0.00)`, frozen header, auto-fit. `noEmDash` cleans generated text and tests assert that prompts, exports and commentary contain no em dashes or en dashes. |
| 7. QBO conventions | Posting rules are per entity. `buildMemo` produces `EVENT | BUCKET | PAYEE | DETAIL || bank text`. Each batch line carries the blank-payee flag, and the Claude for Chrome prompt states it. |

---

## Part 3. Architecture and stack

**Next.js 16 App Router, React 19, TypeScript strict, Tailwind v4, shadcn/ui.** As specified. Pages are server components that load data and hand plain props to small client components. Mutations are server actions wrapped in one helper (`runAction`) that requires the user, catches errors, revalidates and makes auditing uniform.

**One data interface, two backends.** Features talk to a small typed `Store` (`list`, `get`, `find`, `insert`, `update`, `remove`, `putFile`, `getFile`). Behind it is either Supabase with row-level security or a seeded in-memory demo store. This is what makes the app demo instantly with no accounts, keeps features independent of the database client, and lets the engines be unit tested without a database.

**Money is integer cents, signed by effect on the account balance.** No floating point anywhere. A card balance is negative. This makes the tie-out identity the same for bank and card accounts.

**Pure engines, thin services.** Matching, classification, rules, close status, waterfall, music math, report building, open items grouping, the Chrome prompt and the digest are pure functions in `src/lib/engine/` with Vitest tests. Services load rows, call an engine, and write results.

**Close status is derived, never set.** `refreshCloseStatus` recomputes each account's status from facts (statement present, tie-out run, holds pending, batches verified, reconciliation verified, package sent). Nobody can click an account to "Reconciled".

**The database is the last line of defense.** Check constraints mirror the guardrails (see Part 2), so a bug in application code cannot record an impossible state.

**Security model.** Single tenant: every active, allowlisted user may work on every client, and nobody else can read anything. Sign-ups are blocked by a database trigger even if they are accidentally enabled in the Supabase dashboard. There are no public routes. A production deployment without a database fails closed and shows a setup page.

**Claude usage.**

- Two tiers: a fast model for extraction and bulk classification, a deep model for variance leads, settlement extraction and commentary. Both are environment-overridable.
- Every call returns structured output validated against a strict schema. Malformed output is an error, not a best effort.
- The stable house rules and each entity's chart of accounts and standing rules are sent as cached prompt blocks, sorted deterministically so the cache actually hits.
- Long work (a 500-line statement, a large PDF) runs as a resumable job: a row with a cursor, advanced in time-boxed steps with a progress bar, with up to three retries and a manual retry.
- Token use and cost are recorded per call with client, entity, period and task, and shown under Settings.
- Server-side refusal fallbacks are enabled so a declined request is retried on a fallback model instead of failing the job.
- Every Claude feature has a deterministic fallback. Without an API key the app runs on rules alone and says so.

**Email.** Resend, behind one function. Without configuration, sends are recorded as simulated, which keeps the demo honest and safe.

**PDF.** `@react-pdf/renderer` rather than a headless browser: it runs inside a serverless function with no Chromium, and gives exact control of a formal statement layout.

**Excel.** `exceljs`, behind one builder so formatting rules cannot drift between exports.

**Visual language.** Warm paper canvas, white cards, deep slate ink, Plus Jakarta Sans for text and JetBrains Mono with tabular figures for every number. Color means state and nothing else: emerald for reconciled and verified, amber for held and upcoming, coral for variances and overdue, indigo for anything Claude proposes or Claude for Chrome executes, neutral for idle. Dark mode is deep slate.

---

## Part 4. Known limits

- **QBO data arrives by export.** The app reads QBO through uploaded reports, which is deliberate (it never needs QBO credentials) but means its view of QBO is as fresh as the last upload.
- **PDF statements need the Claude API.** Without a key, upload the bank's CSV or enter statement balances by hand.
- **Reports come from QBO.** Package statements are built from uploaded P&L and Balance Sheet exports. The app adds subtotals, a cash summary and eliminations in the Combined View. It does not compute its own trial balance.
- **Single tenant.** There is no per-client access control between staff. Every active user sees every client.
- **Digest timing.** The digest runs once a day at a fixed UTC hour set in `vercel.json`.
- **Upload size.** In sign-in mode the browser sends each file straight to the private bucket, into the user's own `incoming/` folder. The app then reads it from there, runs every vault check, files its own copy under the entity and removes the staged copy, so the host's request size limit never applies. The limit is 20 MB per file, which keeps a PDF inside what Claude accepts in one request. A staged file left behind by a closed tab is private, is never treated as a document, and is cleared the next time that user opens the vault once it is six hours old. Demo mode has no storage the browser can reach, so files go through the app: 10 MB, and 4 MB on Vercel.
- **Drift alerts name the changed rows when the month's snapshot is on file.** Every month verified through the app has one. The seeded demo months do not, so their alert gives only the row count and net amount then and now, and the changed row is found in QBO's audit log.
- **Voided transactions.** A QBO export shows a voided transaction at 0.00. A voided check is linked to its bank line by check number. A voided transaction without a check number shows up as a missing QBO entry instead.
- **Preliminary packages.** A package can be sent while accounts are unreconciled only as a preliminary copy. It is marked preliminary on the cover and in the email, stays a draft and does not complete the close.
- **Saving a draft is not one database transaction.** A versioned draft is written as three inserts. A failure between them leaves a draft without its change log, which is visible on the Drafts page.
- **Audit Log page.** It loads the newest 2,000 entries for the selected scope. Older entries stay in the database.
- **Not exercised in this build.** Live Claude API calls and real Resend sends were not run (no keys in the build environment): both paths are covered by tests with the API mocked, and by the simulated-send path. The Supabase backend was verified against a local Supabase stack, not a hosted project: `npm run check:supabase` proves the access rules, and `npm run check:loop` runs the whole monthly loop through the app's own services on real Postgres with every database rule enforced. The system check under Settings exists to close the remaining gap: run it once on the real deployment.
