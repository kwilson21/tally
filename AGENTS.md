# Tally

A family budgeting app on Cloudflare Workers (`wrangler.jsonc`), with a public demo at `tally-demo.thesuperhuman.us`.
Target stack: Hono + Hono JSX + HTMX 2 + idiomorph, plain TypeScript + Zod + `Intl`, Drizzle ORM + D1, Biome + `tsc` + Vitest.

## Source of truth

- **Spec:** `docs/superpowers/specs/2026-09-22-tally-design.md` — build only what is in the spec; put new ideas on its Later list.
- **Decisions & plan:** `docs/archive/decisions.md` (settled historical decisions) and `ROADMAP.md` (completed phases and upcoming work).
- **Design system:** `DESIGN.md` and `/design-system` (local dev and demo only; excluded from `src/entry-prod.ts`). UI changes start with tokens and components in the catalog.

## Core domain rules

- **Money & signs:** Store and calculate money as integer cents (`number`), never floats; format to dollars only for display (`src/money.ts`). Plaid amounts are positive for money out.
- **Dates & time zones:** Keep dates as Plaid `YYYY-MM-DD` strings without timezone conversion; compute "today" and month boundaries with standard `Intl` / calendar helpers in `src/dates.ts`.
- **AI boundaries:** AI suggests, code calculates, people decide. Call Plaid and Jev via plain `fetch` (no SDKs): Jev in `src/ai/categorize.ts`, Workers AI in `src/ai/suggest-name.ts`, and store web lookup in `src/ai/lookup-store.ts`.
- **Diagrams:** `pele` (`src/views/diagrams/pele-diagram.tsx`) renders server-side Mermaid SVGs for architecture and state diagrams and is kept isolated as-is.

## Architecture & code organization

- **Server-owned state:** Render HTML on the server with Hono JSX + HTMX 2 (`idiomorph` for `morph:outerHTML` and `morph:innerHTML`, `hx-disabled-elt` for in-flight controls, `hx-disable` to disable HTMX in specimens).
- **HTMX status handling:** `htmx:beforeSwap` in `public/js/toast.js` swaps 4xx/502 server-rendered alerts unless `data-quiet` or an edge auth/gateway error (`401`, `403`, `500`, `503`, `504`).
- **Client JS boundary:** No client-side framework. Keep custom JS strictly in `public/js/` (`money.js`, `toast.js`, `sheet.js`, `keyboard.js`, `plaid-link.js`, `push.js`, `home-seen.js`, `feedback-*.js`, `ds.js`) and `public/sw.js`.
- **Boundary validation:** Parse untrusted inputs (forms, Plaid payloads, CSVs, stored JSON) once at the edge with Zod (`src/edge.ts`, `src/edge-kinds.ts`) and length limits in `src/limits.ts`. Internal rules take typed requests and never re-parse; avoid bare `Number`/`parseInt`/`parseFloat` in `src/routes/` (`route-number-guard.test.ts`).
- **Single-writer rules:** Keep `NEEDS_CATEGORY` in `src/db/transactions.ts`, `BILL_AMOUNT_TOLERANCE_PERCENT` in `src/bills/status.ts`, and `plaid_items` status/disconnect writes exclusively in `src/db/plaid-items.ts`.
- **Rules & results:** Write domain decisions as plain synchronous TypeScript rules in `src/rules/` (`rule(...)` from `src/rules/terms.ts`), returning `Result<T, E>` and `TaggedError` subclasses (`src/result.ts`).
- **Guarded persistence:** Persist rule writes via `decideAndSave` / `guardedSave` (`src/db/guarded-save.ts`) so writes only commit while the facts read remain unchanged (retrying guard races up to 3 attempts).
- **State machines:** Model multi-step workflows with the plain TypeScript `defineMachine` / `transition` helper in `src/machines/next.ts` (rendered in `/design-system` via `src/views/diagrams/machine-diagram.tsx` and `machine-table.tsx`).
- **Database & Drizzle ORM:** Use Drizzle ORM (`drizzle(db)`) with `src/db/schema.ts` for all standard CRUD and reads, with **zero raw SQL in `src/routes/`**.
- **Allowed raw SQL:** Raw D1 `.prepare()` / `.batch()` calls belong only in `src/db/` for SQLite-specific queries (`json_*`, CTEs, `PRAGMA`, partial-index `ON CONFLICT`, or atomic `NOT NULL` guard-trigger batches).
- **Migrations & schema parity:** SQL files in `migrations/*.sql` are the source of truth; update `src/db/schema.ts` alongside any migration (`test/infra/db-schema.test.ts` enforces parity).
- **Environments & workflows:** `wrangler.jsonc` defines local (`tally`, no `ai` or `triggers`), `env.demo` (`tally-demo`, nightly reset `0 9 * * *`), and `env.production` (`tally-production`, `src/entry-prod.ts`, `EMAIL`, crons `0 9 * * *`, `0 10 * * *`, `* * * * *`). `SortWorkflow` (`src/sort-workflow.ts`) is bound as `SORT` per environment.
- **Feature layout:**
  - Routes: `src/routes/` (with sub-routers under `transactions/`, `bills/`, `settings/`).
  - Views: `src/views/{accounts,bills,diagrams,home,layout,settings,setup,suggestions,transactions,ui}/`.
  - Tests: `test/{accounts,ai,bills,budgets,design-system,infra,machines,settings,setup,transactions}/`.

## Security, privacy & accessibility

- **Identity:** Authenticate users exclusively via the verified Cloudflare Access JWT (`Cf-Access-Jwt-Assertion`), never the raw `Cf-Access-Authenticated-User-Email` header.
- **Secrets & demo isolation:** Never commit `.dev.vars`, never expose Plaid secrets or production bindings to `demo`, and never log tokens, secrets, or transaction details. Set secrets with `wrangler secret put <NAME> --name <worker>`.
- **HTMX headers:** Build every `HX-Trigger*` header via `hxTrigger(...)` (`src/htmx.ts`) so headers remain ASCII-safe; pair user actions with `toast` + `announce` keys.
- **Accessibility:** Provide labeled forms, visible focus rings, `>= 44px` (`min-h-11`) touch targets, `role="alert"` on errors, and `aria-live` announcements for HTMX swaps (or explicit focus moves; never live lists).

## Golden example files

- **Route:** `src/routes/plans.tsx` — Zod edge parsing, rule/save orchestration, `hxTrigger` feedback, Hono JSX sheets.
- **Rule:** `src/rules/budgets.ts` — pure synchronous `rule(...)` definitions with typed `TaggedError` refusals.
- **Drizzle DB:** `src/db/planned-expenses.ts` — `drizzle(db)` queries plus documented SQLite-specific expressions.
- **View:** `src/views/home/budget-sheet.tsx` — feature-scoped Hono JSX view using `MoneyInput`, `Button`, and HTMX 2 attributes.
- **Test:** `test/budgets/budget-saves.test.ts` — Workers-runtime (`cloudflare:workers`) persistence, guard-trigger, and race-retry tests.

## Static guardrails & testing

- **Guardrail tests (`test/infra/`):**
  - `db-schema.test.ts` (Drizzle schema matches `migrations/*.sql`) and `demo-config.test.ts` (`wrangler.jsonc` safety)
  - `one-definition.test.ts`, `route-number-guard.test.ts`, `htmx-trigger.test.ts`, `text-limits.test.ts`
  - `in-step-comments.test.ts`, `test/accounts/plaid-item-writes.test.ts`, and `verification/no-secret-logs.test.ts`
- **Test runtime:** Import `env` and `exports` from `cloudflare:workers` (never deprecated `cloudflare:test`); keep existing characterisation, corpus, and answers suites intact.
- **No shortcuts:** Never bypass checks with `any`, `@ts-ignore`, `@ts-expect-error`, or lint suppressions.

## Development workflow

- **Tests first:** Write failing unit/Workers tests for pure money/rule logic and routes; keep E2E for critical flows.
- **UI changes:** Add or update tokens/components in `DESIGN.md` and `/design-system` (`src/design-system/catalog/`) alongside app views.
- **Docs & specs:** Check current official documentation for Cloudflare Workers, Hono, HTMX 2, Drizzle ORM, and Zod APIs before implementing.

## Canonical commands

- **Local dev & DB:**
  - `pnpm run dev` (`wrangler dev`)
  - `pnpm run db:migrate:local` (`wrangler d1 migrations apply tally-local --local`)
  - `pnpm run db:seed:local`
- **Build & types:**
  - `pnpm run build` (`build:vendor` + `build:css`)
  - `pnpm run cf-typegen` (`wrangler types` -> `worker-configuration.d.ts`)
  - `pnpm run typecheck` (`tsc --noEmit && tsc --noEmit -p test/tsconfig.json`)
- **Lint & format:**
  - `pnpm run lint` (`biome check .`)
  - `pnpm run format` (`biome check --write .`)
- **Tests:**
  - `pnpm test` (`vitest run`)
  - `pnpm run test:feedback-integration`
  - `pnpm run e2e` (against a migrated local server on port 8787)
- **Config dry-run & deploy:**
  - `WRANGLER_SEND_METRICS=false pnpm exec wrangler deploy --dry-run --env demo`
  - `WRANGLER_SEND_METRICS=false pnpm exec wrangler deploy --dry-run --env production`
  - Owner-approved deploys only:
    - `pnpm exec wrangler deploy --env demo --var "APP_VERSION:demo <short sha>" --message "demo <short sha>"`
    - `pnpm exec wrangler deploy --env production --var "APP_VERSION:vYYYY.MM.DD <short sha>" --message "vYYYY.MM.DD <short sha>"`
- **Git:** Conventional Commits (`feat:`, `fix:`, `refactor:`, `test:`, `docs:`, `chore:`, `ci:`).
