# ZEMA Close

Internal web app for a CPA and music business management practice: QuickBooks Online bank and card reconciliations, transaction categorization, client open items and monthly close packages. It works alongside Claude for Chrome (which performs the clicks inside QBO) and the Claude API (which reads documents and drafts suggestions).

- Product spec: [docs/SPEC.md](docs/SPEC.md)
- Why it is built this way, and the original ideas: [DESIGN_DECISIONS.md](DESIGN_DECISIONS.md)
- Going live on Vercel and Supabase, and using the Runner with Claude for Chrome: [DEPLOY.md](DEPLOY.md)
- Conventions for anyone (or any agent) changing the code: [AGENTS.md](AGENTS.md)

## Run it now

```bash
npm install
npm run dev
```

Open http://localhost:3000. With no configuration the app starts in demo mode with fictional seeded data: a touring artist with an operating LLC, a touring LLC, a studio LLC and an excluded foundation, plus two smaller clients. Ten months are closed and the current close month is in progress, with holds, a missing feed line, a show settlement variance, a Claude for Chrome batch and open client questions.

Sample files to upload are in `samples/`.

## The monthly loop

| Step | Page | What happens |
| --- | --- | --- |
| 1 | Document Vault | Upload statements (PDF or CSV) and QBO exports. Duplicates are rejected by SHA-256. |
| 2 | Tie-Out | Statement versus QBO, side by side. The proof strip shows the difference, what explains it, and what does not. |
| 3 | Hold Queue | Classify and approve held lines, save standing rules, route questions to the client or to internal notes. `J` `K` move, `A` approve, `R` rule, `Q` question. |
| 4 | Runner | Approved lines become batches of 5 to 10. Copy the prompt into Claude for Chrome, paste its run report back, verify. Then the reconciliation card: finish only at $0.00 difference. |
| 5 | Open Items | Client-facing questions and internal notes, strictly separate. Export to Excel, email after approval, import the answers. |
| 6 | Packages | P&L, balance sheet, project P&L, cash summary, commentary. Preview, then Approve and Send. Until every account is reconciled, only a copy marked preliminary can go out, and the close stays open. |

Around the loop: Today (what is blocking each close), Close Tracker (clients, entities and accounts by month), Calendar, Standing Rules, Touring (settlements, withholding, label advances, intercompany, loans), Adjustments, Drafts, Audit Log, Clients, Settings.

## Guardrails

1. Every row belongs to one entity. Entities are never mixed.
2. Nothing posts to QBO, deletes source data, changes bank rules or emails a client without an explicit click by the signed-in CPA. The app never calls QBO.
3. Variances are shown to the cent. Nothing is netted or plugged. Every number cites its source.
4. No category without support. Payee-only is `Low Confidence (Payee Only)`. No support is `Unclassified / Hold` plus a drafted question.
5. Only last-4 identifiers are stored or shown.
6. Workbooks use Arial with negatives in parentheses. No em dashes in generated text.
7. Per-entity QBO conventions and the memo format `EVENT | BUCKET | PAYEE | DETAIL || bank text`.

## Layout

```
docs/SPEC.md              product spec
supabase/migrations/      schema, row-level security, private storage
supabase/seed.sql         fictional demo data for local Postgres (generated)
samples/                  sample statement and QBO export files
src/app/(app)/            signed-in pages, one folder per module
src/app/api/              upload, downloads, exports, jobs, scheduled digest
src/components/app/       shared UI kit (pills, money, page header, shell)
src/components/ui/        shadcn/ui components
src/lib/engine/           pure logic with unit tests (matching, rules, close status, music math)
src/lib/services/         server-side operations that read and write the store
src/lib/ingest/           upload parsing (statement CSVs, QBO exports) and the ingestion pipeline
src/lib/pdf/              the monthly package PDF
src/lib/llm/              Claude API client, prompts and tasks
src/lib/db/               typed store with Supabase and demo backends
src/lib/seed/             the demo dataset
src/proxy.ts              sign-in gate for every request
test/supabase/            the monthly loop run against the local Supabase stack
```

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Start locally (demo mode unless Supabase variables are set) |
| `npm run build` | Production build |
| `npm run typecheck` | TypeScript, strict |
| `npm run lint` | ESLint |
| `npm test` | Unit tests |
| `npm run samples` | Regenerate the sample upload files |
| `npm run seed:sql` | Regenerate `supabase/seed.sql` from the demo dataset |
| `npm run db:reset` | Rebuild the local Supabase database from migrations and seed |
| `npm run check:supabase` | Local stack only: proves the allowlist, row-level security, private storage and database rules (38 checks) |
| `npm run check:loop` | Local stack only: runs the whole monthly loop through the app's own services as a signed-in principal, on real Postgres with every rule enforced |

## Configuration

Copy `.env.example` to `.env.local`. Every variable is explained there and in [DEPLOY.md](DEPLOY.md). Without a Claude API key the app runs on its rules engine. Without an email key, sends are recorded as simulated.
