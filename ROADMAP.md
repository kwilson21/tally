# Roadmap

Each phase is a GitHub milestone or label. Completed phases are recorded here alongside the completed architecture modernization and the remaining product milestones.

## Product & architecture status

| Phase | Goal | Status | Reference |
|---|---|---|---|
| 0. Setup | Repo, rules, CI, skeleton | Complete | [milestone 1](https://github.com/kwilson21/tally/milestone/1) |
| 1. Core demo live | Home + Transactions on seed data at `tally-demo.thesuperhuman.us` | Complete | [milestone 2](https://github.com/kwilson21/tally/milestone/2), [review](docs/reviews/phase-1.md) |
| 2. Family on the core | Plaid sync + Cloudflare Access + Settings | Complete | [milestone 3](https://github.com/kwilson21/tally/milestone/3) |
| 3. Bills and splits | Bills screen, splits, bill matching/finding, cash, refunds, multi-select | Complete | [milestone 4](https://github.com/kwilson21/tally/milestone/4), [review](docs/reviews/phase-3.md) |
| 3.5 Numbers you can trust | Income rules, household time zone, merchant keys, transfer exclusions, pending, bill/refund guards, error pages | Complete | label [`phase-3.5`](https://github.com/kwilson21/tally/labels/phase-3.5) |
| 4. Trends, balances, suggestions | How Tally works, Trends, Net-worth chart, merchant & category suggestions (Documents moved to Later list) | Complete | [milestone 5](https://github.com/kwilson21/tally/milestone/5) |
| AI that earns its place | AI switches, unified review screen, SortWorkflow, store web lookup (`0074`–`0080`), demo without AI | Complete | label [`ai`](https://github.com/kwilson21/tally/labels/ai), [store lookup spec](docs/superpowers/specs/2026-11-12-store-lookup-design.md) |
| 5. From the original app | Past months, savings goals, planned one-time expenses, partial/cadence bills, Apple Card upload, organize & rule offers, first-week setup, push/ready email | Complete | label [`phase-5`](https://github.com/kwilson21/tally/labels/phase-5) |
| Architecture modernization | Standard stack (`wrangler.jsonc`, HTMX 2 + idiomorph, plain TS state machines, plain TS + Zod + `Intl`, Drizzle ORM unification, feature-organized `src/views/` & `test/`, Biome + `tsc` + Vitest) | Complete | `AGENTS.md`, `wrangler.jsonc` |
| Design system (track) | `/design-system` catalog, tokens, quiet motion, squircle corners; remaining component reviews & sign-offs | Ongoing | `DESIGN.md`, label [`design-system`](https://github.com/kwilson21/tally/labels/design-system) |
| Onboarding | Dedicated first-visit onboarding replacing interim setup/start-here flows (`#95`) | Upcoming | [#95](https://github.com/kwilson21/tally/issues/95) |
| 6. Receipts, bills and invoices | Receipt scanning and line-item categorization (`spec §8.9`) | Upcoming | [receipts coverage](docs/reviews/receipts-original-coverage.md) |

## Completed product foundations

- **Back-end rule & persistence layer:** All write handlers evaluate synchronous plain TypeScript rules (`src/rules/`) and persist through guarded Drizzle/D1 transactions (`src/db/guarded-save.ts`), backed by `src/db/schema.ts` (parity-checked against `migrations/0001`–`0081`).
- **Store lookup & AI transparency:** Store lookup (`src/ai/lookup-store.ts`), Jev categorization (`src/ai/categorize.ts`), and Workers AI name suggestions (`src/ai/suggest-name.ts`) respect per-feature toggles, privacy marks, and "What AI did" reporting, with `/how-it-works` reflecting live household/demo calculations.
- **Reliability & hardening:** Hardened cron routing (`0 9 * * *`, `0 10 * * *`, `* * * * *`), Plaid webhook verification, sync leases, Apple Card CSV import, reconnect email/push delivery, and production bundle splitting (`src/entry-prod.ts` omits `/design-system`).

## Architecture modernization (6-phase completion)

1. **Pruned dead weight & simplified tooling:** Removed 36 legacy `proposals-*.tsx` files, `@xstate/effect`, `lemmascript`/Dafny CI, `tools/oxlint/anti-slop`, and `Temporal` (replaced with standard `Intl` and calendar helpers in `src/dates.ts`), while keeping `pele` (`src/views/diagrams/pele-diagram.tsx`) isolated for server-side Mermaid SVGs.
2. **Standardized infra & frontend:** Migrated from `cf` beta / `cloudflare.config.ts` / `wrangler.config.ts` to standard `wrangler.jsonc` (passing `APP_VERSION` via `--var`), and upgraded from HTMX 4 beta to stable HTMX 2 (`2.0.11`) + `idiomorph` (`0.8.0`) with `htmx:beforeSwap` handling in `public/js/toast.js`.
3. **Plain TypeScript state machines:** Replaced `xstate@6.0.0-beta.1` with a compact `defineMachine` / `transition` helper in `src/machines/next.ts`, keeping all 10 state machines, catalog diagrams, and transition tables intact.
4. **Plain TypeScript + Zod:** Replaced `effect` across boundary schemas (`src/edge.ts`, `src/edge-kinds.ts`), rules (`src/rules/`), guarded saves (`src/db/guarded-save.ts`), Plaid client/leases (`src/plaid/`), and store lookup (`src/ai/lookup-store.ts`).
5. **Modular files, Drizzle ORM & feature layout:** Split `src/routes/{transactions,bills,settings}/`, `src/db/transactions/`, and `src/design-system/catalog/`; organized `src/views/` and `test/` by feature; and unified standard CRUD/reads on Drizzle ORM with zero raw SQL in `src/routes/`.
6. **Agent docs & repository hygiene:** Consolidated concise tool-agnostic `AGENTS.md` (with `CLAUDE.md` symlink), archived historical decisions to `docs/archive/decisions.md`, refreshed `ROADMAP.md`, cleaned merged local branches, and prepared local release notes.

## Upcoming work

- **6. Receipts, bills and invoices:** Spike on real family receipts (`spec §8.9`, `docs/reviews/receipts-original-coverage.md`), followed by incremental receipt parsing, storage, and line-item categorization.
- **Design system & onboarding polish:** Complete remaining component reviews (`#80`, `#86`) and full onboarding flow (`#95`).
- **Later list:** Unscheduled items (such as Documents `#32`) remain tracked in `docs/superpowers/specs/2026-09-22-tally-design.md` §12.
