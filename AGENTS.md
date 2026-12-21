<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->

# ZEMA Close: project conventions

Internal web app for a CPA practice: QBO bank and card reconciliations, hold triage, Claude for Chrome execution batches, client open items and monthly packages. The full product spec is `docs/SPEC.md`. Design rationale is in `DESIGN_DECISIONS.md`.

## Guardrails (never weaken these)

1. **Entity separation.** Every row belongs to exactly one entity. Never mix entities in a query, table, export or email. Cross-entity views exist only as explicit intercompany pairs and the optional Combined View. Entities and accounts flagged `is_excluded` are shown but never swept into closes or totals.
2. **CPA-only gates.** Nothing posts to QBO, deletes source data, changes bank rules or emails a client without an explicit approval click by the signed-in CPA. The app never calls QBO. Email goes only through `sendApprovedEmail` in `src/lib/email.ts`.
3. **Never fabricate, net or plug.** A variance is shown to the cent. Never create an entry to force $0.00. Every displayed number cites its source (statement line number, QBO `row_ref`, document name).
4. **No guessing.** A category needs a document, QBO memo, standing rule or confirmed answer. Payee-only is always `Low Confidence (Payee Only)`. No support means `Unclassified / Hold` plus a drafted question. `enforceGuardrails` in `src/lib/engine/classify.ts` is the single enforcement point.
5. **Masking.** Only last-4 identifiers are stored or shown (`...2055`). Use `maskAccount`, `redactSensitive`, `clientSafe` from `src/lib/format.ts` for anything client-facing.
6. **Formatting.** Workbooks use Arial, negatives in parentheses, frozen headers (use `buildWorkbook` in `src/lib/excel.ts`). No em dashes or en dashes anywhere: generated text, UI copy, comments, docs. Use commas, colons or "to".
7. **QBO conventions.** Per-entity `posting_rules` (blank vendor on feed lines, stop threshold, auto lane). Memo format `EVENT | BUCKET | PAYEE | DETAIL || bank text` via `buildMemo`.

## Stack facts

- Next.js 16 App Router, React 19, TypeScript strict, Tailwind v4, shadcn/ui (`src/components/ui`, import `cn` from `@/lib/utils`), lucide-react icons, sonner toasts.
- `params` and `searchParams` are Promises: `async function Page({ params }: { params: Promise<{ id: string }> })`. Type them inline. Do not use the global `PageProps`/`LayoutProps` helpers.
- Middleware is `src/proxy.ts`. All signed-in pages live under `src/app/(app)/`, whose layout is `force-dynamic` and already calls `requireUser()`.
- Route handlers: `export async function GET(request: Request, { params }: { params: Promise<{ id: string }> })`. Call `await requireUser()` first in every handler.
- Server action files start with `"use server"` and export only async functions. Wrap each body in `runAction` (`src/lib/action.ts`), which requires the user, opens the store, catches errors and revalidates. Call `audit(store, user, {...})` (`src/lib/audit.ts`) for every mutation. Client components call actions through `useAction()` (`src/components/app/use-action.ts`).
- Files that touch the store, secrets or Claude start with `import "server-only"`. Pure logic goes in `src/lib/engine/` (no server-only, unit tested with Vitest).

## Data

- One interface: `const store = await db()` from `@/lib/db`. Methods: `list(table, { where, orderBy, ascending, limit })`, `get`, `find`, `insert(table, rows[])`, `update(table, id, patch)`, `remove(table, where)` (derived data only), `putFile`, `getFile`, `removeFile` (staged uploads and derived files only, never a filed document). `where` is equality, array = IN, null = IS NULL. Array columns cannot be filtered in `where`: filter in code.
- Row types and enums: `src/lib/db/types.ts`. Insert shape: `NewRow<"table">` (defaults in `src/lib/db/defaults.ts`).
- Two backends behind `db()`: Supabase (RLS) and the seeded in-memory demo store (`.data/demo-db.json`). Never call Supabase directly from features.
- Money is integer cents, signed by effect on the account balance (card balances negative). Dates `YYYY-MM-DD`, periods `YYYY-MM`. Format with `formatMoney`, `formatUsd`, `formatDate`, `periodLabel`. Note `plural(n, "item")` returns `"3 items"` including the number.
- Scope: `const ws = await loadWorkspace()` (`src/lib/data.ts`) gives `ws.scope.period`, `ws.client`, `ws.clients`, `ws.includedEntities`, `ws.includedAccounts`, `ws.entityIds`, `ws.registry` (maps by id), `ws.settings`. Filter transactional tables by `entity_id: ws.entityIds` and usually `period: ws.scope.period`. `loadCloseSnapshot()` (`src/lib/close-data.ts`) adds account periods, holds, batches, questions, alerts and blockers.
- Services (`src/lib/services/`): `runAccountTieout`, `refreshCloseStatus(store, entityId, period)` (call after anything that changes close facts), `ensureAccountPeriod`, `ensureClosePeriod`, `clientSiblings`, `startClassifyJob` / `stepClassifyJob` / `retryJob`, `createQuestion`, `nextQuestionNo`.
- Uploads: `ingestUpload` in `src/lib/ingest/pipeline.ts` is the only way a file enters the vault (dedupe by SHA-256, wrong-account and wrong-month refusals, foot check, drift check on register uploads). In sign-in mode the browser first stages the file in private storage under `incoming/<user id>/<uuid>/<name>` and `/api/upload` reads it from there (20 MB limit, own folder only: `isOwnStagedPath` in `src/lib/ingest/doc-types.ts`), then removes the staged copy. Parsers in `src/lib/ingest/` are pure. Reports for packages are built by `src/lib/engine/reports.ts` and rendered by `src/lib/pdf/package.tsx`.
- Claude: `callStructured` in `src/lib/llm/client.ts` (strict zod schema, prompt caching, usage logging). Tasks in `src/lib/llm/`. Always handle `llmAvailable() === false` with a deterministic fallback.
- System check: `runSystemCheck` in `src/lib/services/system-check.ts` (Settings, principal only) proves the database, storage, both Claude tiers and email on the live deployment. When a new outside dependency is added, add a check for it there.

## UI kit (`src/components/app/`)

- `PageHeader`, `Section` (white card with header), `StatCard`, `EmptyState` from `page-header.tsx`.
- `Pill` and `Callout` with `tone`: `ok` (emerald: reconciled, matched, verified), `warn` (amber: held, upcoming), `bad` (coral: variance, missing, overdue, feed error), `ai` (indigo: Claude insight, suggested rule, Chrome batch), `idle` (neutral). Tailwind classes exist for each: `bg-ok-soft text-ok border-ok-line`, same for `warn`, `bad`, `ai`, `idle`.
- `StatusPill` (close status), `ConfidenceBadge` from `status-pill.tsx`. `Money` (mono, tabular, parentheses; `variance` prop colors zero emerald and non-zero coral) and `Mask` from `money.tsx`.
- Figures always use the `num` class (JetBrains Mono, tabular). Cards use `card-surface`. Keyboard hints use `kbd`.
- Pages are server components that load data and pass plain props to small client components. Layout is responsive: tables scroll horizontally inside their card on mobile.

## Database rules the code must satisfy

Postgres enforces these (the demo store does not, so follow them in code):

- `account_periods`: `recon_status = 'verified'` only when `unexplained_cents` is 0.
- `hold_items`: status `approved`, `batched` or `posted` requires `decided_category` and `decided_by` (set `decided_memo` and `decided_at` too). `payee_only` evidence is never `high` confidence. `none` evidence is always `low`. One hold per `statement_line_id`.
- `qbo_action_batches`: any status other than `draft` requires `approved_by` and `approved_at`.
- `open_questions`: `audience = 'internal'` rows never get `first_sent_at` or `times_sent > 0`.
- `show_settlements`: status `matched` requires `variance_cents = 0`.
- `proposed_adjustments`: any status other than `proposed` requires `decided_by` (set `decided_at` too).
- `financial_packages`: status `sent` requires `approved_by` and `sent_at`. One package per client, entity (or combined) and period.
- `documents`: unique per `(entity_id, sha256)`. `coa_accounts`: unique per `(entity_id, name)`.
- `audit_logs` and `email_logs` are append-only.
