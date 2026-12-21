# ZEMA Finance: QBO Reconciliation & Monthly Close Dashboard (Claude Code Build Prompt)

## 1. Mission & Product Vision

Build an internal, remote-accessible web application for **Zema Finance LLC** (a CPA and music business management practice) to run end-to-end QuickBooks Online (QBO) bank/card reconciliations, transaction categorization, client open-item tracking, and monthly financial close packages.

This tool replaces ad-hoc spreadsheets, scattered PDF statements, and manual email follow-ups with one sleek, disciplined accounting workspace. Because QBO's API does not support bank-feed categorization, matching, or reconciliation, the dashboard must be engineered to work hand-in-hand with **Claude for Chrome** as the browser execution layer, while using the **Anthropic Claude API (Option A)** inside the app for document parsing, categorization, tie-outs, question generation, and executive commentary.

### Creative Partner Mandate
Treat this specification as your foundation, not a ceiling. As you architect and build the app, **actively invent and integrate high-leverage ideas** that make a CPA's monthly close faster, sharper, and more enjoyable to use. Think about smart micro-workflows (e.g., anomaly alerts, keyboard-driven triage, visual tie-out indicators, smart rule suggestions, batch progress trackers, or one-click variance drilldowns). Document every original idea you add in a `DESIGN_DECISIONS.md` file in the repo so the team can review and iterate on them.

---

## 2. Visual Design & UX Direction

Make this a genuinely enjoyable tool to open every day, not a sterile legacy accounting grid.

- **Aesthetic:** Sleek minimalist with warmth and clarity. Generous whitespace, crisp borders, subtle elevation, and zero visual clutter.
- **Typography:**
  - UI & headings: `Plus Jakarta Sans`, `Geist`, or `Inter` (clean geometric/neo-grotesque).
  - Financials, dates, account masks, and tie-out tables: `JetBrains Mono` or `Geist Mono` with `font-variant-numeric: tabular-nums` on every number so decimals and columns align effortlessly.
- **Color System (Non-Monotone, Intentional):**
  - Canvas: Warm alabaster / soft cool-gray surface (`#F8FAFC` or `#FAF9F7`) with crisp white cards, plus an optional deep-slate dark mode.
  - Primary ink: Deep charcoal/slate (`#0F172A`), never harsh pure black.
  - Semantic accents used purposefully:
    - **Emerald / Teal:** Reconciled ($0.00 diff), matched, high-confidence, verified posted.
    - **Warm Amber / Ochre:** Held transactions, medium-confidence items, upcoming recon deadlines.
    - **Coral / Rose:** Balance variances, missing feed lines, overdue closes, feed errors, commingling warnings.
    - **Indigo / Cobalt:** Claude AI insights, suggested rules, and Claude for Chrome execution batches.
- **Interaction Polish:**
  - Keyboard shortcuts (`J`/`K` to move through held transactions, `A` to approve, `R` to save as standing rule, `Q` to send to client questions) so triaging 40+ holds takes minutes.
  - Responsive layout so the principal (Kaleab) can review holds, check close status, or approve a client email remotely from desktop or mobile while traveling.

---

## 3. Architecture, Stack & Remote Access

This is a **ZEMA internal tool** that must be accessible remotely from anywhere (desktop browser + mobile browser) with strong security.

- **Recommended Stack:**
  - **Frontend & API:** Next.js (App Router) + TypeScript + Tailwind CSS + shadcn/ui + TanStack Table + Recharts (for clean cash/close visuals).
  - **Database, Auth & File Storage:** Supabase (PostgreSQL with Row-Level Security, Supabase Auth restricted to ZEMA internal allowlist/invite-only accounts, private encrypted Storage buckets for bank PDFs/settlements/exports).
  - **LLM Engine (Option A):** Anthropic Claude SDK (`@anthropic-ai/sdk`).
    - Route fast, structured extraction and bulk classification to **Claude Sonnet**.
    - Route complex multi-document tie-outs, settlement audits, and monthly financial commentary to **Claude Opus**.
    - Use prompt caching for each entity's Chart of Accounts and Standing Rules to keep latency and token costs low.
  - **Document Generation:**
    - Excel workbooks: `exceljs` (strictly Arial font, accounting formats with negative numbers in parentheses, frozen headers, auto-fit columns).
    - Monthly financial package PDFs: `@react-pdf/renderer` or Playwright PDF export.
  - **Email Delivery:** Resend API or Gmail/Outlook OAuth integration for sending open-item packets and monthly financial packages directly from the dashboard (always behind an explicit CPA approval modal).
  - **Deployment:** Vercel (or Fly.io/Railway) with environment-managed secrets, HTTPS, and zero public routes.

---

## 4. Non-Negotiable Accounting & Security Guardrails

Encode these rules directly into the application's data model, LLM system prompts, and UI workflows:

1. **Strict Entity Separation:** Clients often have multiple entities (e.g., an operating LLC, a touring LLC, a studio LLC, and a non-profit foundation). Every account, document, transaction, rule, and report belongs to exactly one entity. Never commingle entities. Intercompany transfers and cross-entity card payments must be explicitly paired and eliminated only in an optional Combined View.
2. **CPA-Only Final Gates:** Nothing ever auto-posts to QBO, deletes data, modifies bank rules, or emails a client without the CPA's explicit approval click. Filings, signatures, deletions, and fund releases remain strictly human-only.
3. **Never Fabricate, Net, or Plug:** If a statement doesn't tie to QBO or a settlement doesn't tie to a bank deposit, surface the exact dollar variance. Never force a reconciliation to $0.00 with an adjustment entry. Every number must cite its source transaction or document.
4. **No Guessing on Categorization:** Transactions are classified only when backed by a document, QBO memo, standing rule, or confirmed email. If classification relies on payee name alone, tag it `Low Confidence (Payee Only)`. Without support, route it to `Unclassified / Hold` and generate a question.
5. **Sensitive Data Masking:** Never display or export full SSNs, EINs, bank account numbers, routing numbers, IBANs, credit card numbers, or passwords in client-facing Excel files, emails, or UI summaries. Mask all identifiers to the last 4 digits (e.g., `...2055`, `...1476`). Store raw PDFs only in private encrypted buckets.
6. **Formatting Standards:** All generated Excel workbooks use **Arial**, show negative numbers in parentheses `(1,234.56)`, and contain **no em dashes** in any generated text, memos, questions, or client emails.
7. **QBO Bank-Feed Rules:** Support per-entity QBO conventions, including keeping the `Vendor/Payee` field blank on feed lines when configured, and enforcing the structured memo standard: `EVENT | BUCKET | PAYEE | DETAIL || bank text`.

---

## 5. Core Modules & Feature Specifications

### Module 1: Client, Entity & Account Registry
- Hierarchy: `Client -> Entity -> Financial Accounts` (checking, savings, credit card, multi-currency wallets like Airwallex, plus an "Excluded / Non-LLC" flag for accounts like Coogan trust accounts or separate foundations so they are never accidentally swept in).
- Per-entity settings: QBO company name, subscription type (e.g., QBO Essentials vs. QBO Ledger), accounting basis (Cash/Accrual), statement close day per account, default contacts (client, manager, bookkeeper), and entity-specific posting rules (e.g., blank vendor rule, $25,000 stop threshold for unknown payees/receipts, auto-post same-day same-amount charges under $500, personal card charges categorized by merchant rather than defaulting to Owner Draws).

### Module 2: Document Vault & Smart Ingestion
- Drag-and-drop upload zone per client, entity, and period for:
  - Bank & credit card statements (PDF or CSV).
  - QBO exports (Transaction Detail by Account, Transaction List by Date, Profit & Loss, Balance Sheet, Account List).
  - Supporting docs (show settlements, vendor invoices, loan amortization schedules, wire confirmations).
- Automatic duplicate-file detection (SHA-256 hash).
- Claude API ingestion pipeline parses uploaded PDFs/CSVs into normalized transaction rows with statement ending date, opening balance, and ending balance, flagging any OCR ambiguity for human verification.

### Module 3: Statement-to-QBO Tie-Out & Gap Detector
- Side-by-side reconciliation engine comparing parsed statement lines against QBO register/detail exports for each account and period.
- Automatically flags and categorizes discrepancies:
  - **Missing from QBO:** Statement lines absent from QBO, split into "After feed cutoff (waiting in For Review)" vs. "Before feed cutoff (genuinely missing)."
  - **QBO-Only Lines:** Transactions in QBO with no matching statement line (potential duplicates, wrong-entity postings, or unissued checks).
  - **Bank vs. Posted Balance Gap:** Exact waterfall explaining why QBO posted balance differs from statement ending balance, item by item.
  - **Data Hygiene Alerts:** Duplicate charges, voided-in-QBO but cleared-at-bank items, bank-account-coded-to-itself ACH lines, card payments accidentally booked as expenses, and QBO bank feed error flags (e.g., Error 377).

### Module 4: In-Dashboard Hold Queue & Standing Rules Engine
- Clean triage workspace for every held or unclassified transaction.
- Each hold card shows: Entity, Account, Date, Amount, Bank Description, QBO Memo (if any), Claude's suggested bucket/category with confidence badge (`High`, `Medium`, `Low`), and why it was held.
- Actions on each card:
  - **Classify & Approve** (assign Event/Project, QBO Category, Structured Memo, and optional Split).
  - **Save as Standing Rule** (one toggle creates a persistent rule matching payee/text pattern -> category + memo template so future months auto-classify).
  - **Route to Client Questions** (adds it to the client's open-items queue with a drafted one-line question).
  - **Route to Internal CPA Questions** (keeps sensitive CPA judgment calls, related-party flags, or tax questions strictly internal and never exposed to the client).
- Bulk actions for grouped charges (e.g., 50+ monthly ad charges or recurring vendor charges).

### Module 5: Claude for Chrome Execution Bridge (QBO Posting & Recon)
Because QBO's API cannot categorize bank-feed lines, apply complex splits, or execute reconciliations, build a dedicated **Browser Execution Bridge** inside the dashboard specifically designed for **Claude for Chrome**:
- **Approved Action Batches:** Once Kaleab approves classified items, the dashboard groups them into safe execution batches (default 5 to 10 lines per batch) per QBO company and account.
- **Claude for Chrome Runner View:**
  - Clean, machine-readable and human-readable view with semantic `data-*` attributes (e.g., `data-batch-id`, `data-qbo-company`, `data-account`, `data-match-date`, `data-match-amount`, `data-target-category`, `data-memo`).
  - One-click **"Copy Claude for Chrome Prompt"** button that copies a self-contained, strict instruction block (including exact match criteria, target category, structured memo, blank-payee rule, and hard stop rules: never delete/exclude/touch bank rules, stop if an amount doesn't match).
  - One-click **"Export Batch JSON"** for scripted/structured browser workflows.
- **Reconciliation Execution Card:** For each account ready to reconcile, generates the exact parameters for Claude for Chrome (Statement Ending Date, Ending Balance, expected cleared count, strict rule: finish ONLY at `$0.00` Difference with zero adjustments).
- **Post-Execution Verification:** Simple status toggles (`Ready -> In Progress -> Verified in QBO`) with space to drop a confirmation note or screenshot so the close tracker updates immediately.

### Module 6: Open Items Aggregator & Client Excel Export
- Separates questions into two strict tabs: **Client-Facing Open Items** and **Internal CPA Notes**.
- Groups client-facing questions cleanly by category (Bank Deposits, Card & Bank Charges, Settlements, Personal/Owner Payments, Transfers & Intercompany, Tax & Withholding, Documents Still Needed).
- Automatically rolls repetitive charges into compact sub-tables under a single numbered question so the client isn't overwhelmed.
- **Already-Asked Memory:** Tracks every question and document request previously sent to a client (with date sent and status: `Open`, `Answered`, `Superseded`) so new cycles reference open items without re-asking them.
- **One-Click Exports:**
  - Formatted `.xlsx` workbook (Arial, clean tables, dedicated "Client Response" column ready for them to fill in and send back).
  - Import parser so when the client emails back the filled Excel, uploading it auto-maps their answers back onto the held transactions in the dashboard!
  - Direct email draft/send modal from the dashboard to send the open-items workbook to the client.

### Module 7: Recon Calendar & Monthly Close Tracker
- **Close Matrix:** Rows = Clients -> Entities -> Accounts; Columns = Months (Jan to Dec). Color-coded status pills at a glance:
  - `Not Started` -> `Statements Uploaded` -> `Tied Out / Holds Pending` -> `Approved for QBO` -> `Reconciled ($0.00)` -> `Package Sent`.
- **Calendar View:** Shows statement close dates, target recon deadlines, monthly package delivery dates, and recurring tax/reporting milestones (configurable timezone, e.g., EST/CST/PST).
- **Reminders:** Automated in-app alerts and optional daily/weekly digest emails to Kaleab highlighting overdue recons, missing monthly statements, and unanswered client open items older than X days.

### Module 8: Monthly Financial Package Builder & Direct Mailer
- Compiles a client-ready monthly close package per entity (or combined multi-entity view with intercompany eliminated):
  - Profit & Loss (Month + YTD)
  - Balance Sheet (as of period end)
  - Optional Project / Tour P&L breakdown
  - Cash Flow / Working Capital summary
  - Open Items / Action Needed callout
- **Claude Executive Commentary:** Drafts a concise, plain-English CPA cover note (3 to 5 bullet highlights: cash position, key variances, notable inflows/outflows, next steps) with strict no-em-dash formatting. Kaleab can edit inline before finalizing.
- **Direct Client Emailing:** Preview the full email (To, CC, Subject, Body, attached PDF/Excel package) inside the dashboard. Requires an explicit **"Approve & Send Package"** confirmation click, logs the exact timestamp and recipients, and marks the month's close as complete.

### Module 9: Music Industry & Touring Modules (ZEMA Specialty)
Make these modular/toggleable per client so standard business clients stay clean while touring artists get full power:
- **Show-by-Show Settlement Tracker:** Gross guarantee/overage -> itemized deductions (agency commission, venue costs, VAT, state/foreign withholding, merch/VIP splits) -> Net per Settlement -> Matched Bank Deposit -> Variance.
- **Recoverable Withholding Tax Ledger:** Tracks every dollar withheld by jurisdiction (e.g., CA Form 592-B, Canada NR4/Reg 105, UK FEU, MN/other states) with certificate status (`Requested`, `Received`, `Applied to Return`).
- **Label Advance & Recoupment Guardrail:** Flags label advances and recoupable tour support so they are booked to Balance Sheet liabilities rather than misclassified as operating income.
- **Intercompany & Cross-Entity Matcher:** Auto-detects transfers between sibling LLCs and cross-entity card payments (e.g., Entity A paying Entity B's credit card), generating a clean Due-To / Due-From schedule.
- **Loan & Split Amortization Tracker:** Stores principal/interest schedules (e.g., financing loans) and validates every monthly QBO split against the schedule.

### Module 10: Proposed Adjustments, Versioned Drafts & Audit Trail
- **Proposed QBO Adjustments Queue:** Lists every recommended reclass or correcting entry with QBO row reference, account from/to, amount, and reason.
- **Versioned Drafts (Draft 1, 2, 3...):** Snapshot a period's categorization and P&L before and after client answers or reviews, generating an automatic line-by-line Change Log (old bucket, new bucket, dollar impact by leg/category).
- **Full Audit Log:** Every upload, classification, standing rule edit, QBO batch approval, and client email send is timestamped and logged.

---

## 6. LLM Integration Design (Option A: Claude API)

Design the Claude API layer for reliability, auditability, and zero hallucinations:
- **Structured Outputs:** Use strict JSON schemas (via tool use / structured output) for every LLM call: statement extraction, transaction categorization, tie-out anomaly explanation, question drafting, and financial package commentary.
- **Evidence-First Prompting:** Every categorization call receives the transaction details, the entity's Chart of Accounts, its Standing Rules, and any matched supporting doc excerpts. The model must return:
  - `bucket` / `qbo_account`
  - `structured_memo`
  - `confidence` (`high` | `medium` | `low`)
  - `evidence_type` (`standing_rule` | `document` | `qbo_memo` | `payee_only` | `none`)
  - `citation` (exact source reference)
  - `hold_reason` & `draft_question` (when `confidence` is low or evidence is missing)
- **Batch Processing & Resumability:** Process large statements (500+ lines) in background jobs/chunks with live progress bars in the UI, retry logic, and token/cost tracking per client and month.

---

## 7. Suggested Core Database Schema

Start with a clean relational schema in Postgres (Supabase) and expand as needed:
- `users` (ZEMA internal users)
- `clients` -> `entities` -> `accounts` (with `qbo_company_name`, `account_mask`, `statement_close_day`, `is_excluded`)
- `close_periods` (per entity + month: status, recon dates, package sent timestamp)
- `documents` (file metadata, storage path, type, SHA-256 hash, parse status)
- `statement_lines` (parsed bank/card lines with date, amount, description, balance)
- `qbo_transactions` (imported QBO ledger/register lines with row ref, account, memo, status)
- `reconciliation_matches` (links `statement_lines` <-> `qbo_transactions`, match type, variance)
- `standing_rules` (per entity: match pattern, target bucket/account, memo template, created from hold id)
- `hold_items` (triage queue: suggested classification, confidence, status, CPA decision)
- `qbo_action_batches` & `qbo_action_items` (Claude for Chrome execution queue & verification status)
- `open_questions` (audience: `client` | `internal`, category, question text, linked line IDs, status, batch exported, client answer)
- `show_settlements` & `withholding_items` (music/touring module)
- `intercompany_pairs` & `loan_schedules`
- `draft_snapshots` & `change_logs`
- `financial_packages` & `email_logs`
- `audit_logs`

---

## 8. Phased Build Plan

Build iteratively so the app is usable early and rock-solid at each milestone:

1. **Phase 1 (Foundation & Core Recon Loop):** Auth (ZEMA internal), sleek layout & design system, Client/Entity/Account Registry, Document Vault (PDF/CSV upload & parsing), Statement-to-QBO Tie-Out & Gap Detector.
2. **Phase 2 (Claude API Engine, Hold Queue & Claude for Chrome Bridge):** Claude API categorization with confidence & citations, keyboard-driven Hold Queue, Standing Rules engine, and the Claude for Chrome Action Batch & Recon Runner views.
3. **Phase 3 (Client Comms, Calendar & Monthly Packages):** Internal vs. Client Open Items Aggregator, formatted Arial Excel export + answered-Excel re-import, Recon Calendar & Close Matrix with reminders, and the Monthly Financial Package Builder + Direct Mailer with approval gate.
4. **Phase 4 (Music Industry Modules, Versioning & Polish):** Show Settlement Tracker, Withholding Ledger, Intercompany Matcher, Loan Split Checker, Draft Snapshots/Change Logs, and your own creative enhancements.

---

## 9. Deliverables & First Step

Before writing code, briefly present:
1. Your proposed folder structure and any refinements to the stack or schema.
2. **3 to 5 original feature or UX ideas** you recommend integrating into the dashboard to make ZEMA's QBO recon and monthly close workflow even stronger.

Then build the complete application with:
- Clean TypeScript codebase, Supabase SQL migrations, and RLS policies.
- Realistic, **anonymized** seed data (e.g., a multi-entity touring artist client with an Operating LLC, Touring LLC, checking accounts, credit card, sample holds, a missing feed line, and a show settlement) so the entire dashboard can be demoed immediately.
- A `DESIGN_DECISIONS.md` documenting your UX choices and original integrated features.
- A `DEPLOY.md` with step-by-step instructions to deploy remotely (Vercel + Supabase + Anthropic API key + email provider) and how to use the Claude for Chrome Runner tab alongside QBO.
