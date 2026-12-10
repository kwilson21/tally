# Draft Release Notes (post-`v2026.11.12`)

**Status:** Local draft only — do not tag, push, or deploy without owner approval.
**Previous tag:** `v2026.11.12`
**`origin/main` range:** `v2026.11.12..origin/main` (`145` commits through `da4c4ef4`)
**Modernization branch (`codebase_architecture_audit`):** 6-phase target stack & architecture modernization

---

## 1. Highlights on `origin/main` since `v2026.11.12`

### Store lookup & AI sorting
- **Store Lookup (`#984`–`#988`, `#1043`, `#1078`–`#1079`, `#1087`, `#1101`, `#1113`, `#1130`, `#1168`, `#1173`, `#1175`, `#1177`, `#1189`–`#1190`):** Web lookup table, guarded state machine, private store protection, second-ask category & privacy flows, lookup line integration into Jev and Workers AI name suggestions, `"Don't use this"` redraws, and Settings toggle.
- **Sync & sorting reliability (`#1046`–`#1048`, `#1051`, `#1062`, `#1069`–`#1070`, `#1100`, `#1164`, `#1171`, `#1195`, `#1201`–`#1202`):** Concurrent 3-bank sync runs, cursor restart fixes, scoped bank sync lease resource, D1 batching & late pending merges, P2P filtering, and claim retries.
- **Income & transfer credit handling (`#870`, `#878`, `#1027`, `#1080`–`#1081`, `#1085`, `#1090`, `#1117`):** Credits un-excluded or reviewed by a person settle properly and count as income when turned back in.

### Rules, Drizzle schema & boundary hardening
- **Full Drizzle schema coverage (`#963`, `#1001`, `#1016`, `#1036`–`#1037`, `#1049`, `#1052`, `#1060`, `#1119`, `#1131`–`#1167`):** Every application table modeled in `src/db/schema.ts` with automated CHECK, FK, index, and collation parity checks against `migrations/*.sql`, plus Drizzle query migrations across transactions, bills, settings, accounts, and demo reset.
- **Complete write-handler rule cutover (`#961`–`#1004`):** All write handlers evaluate rules before persisting, backed by unified guard-refusal checks (`#1058`, `#1072`).
- **Edge validation & security hardening (`#1006`, `#1053`–`#1118`, `#1203`–`#1208`):** Edge input decoding across routes, Apple Card CSV validation, Plaid webhook/CSP/export/push hardening, client script hardening, cron & ready-email backoff fixes, and split production Worker entrypoint (`src/entry-prod.ts` excluding `/design-system`, `-1.64 MiB` upload).
- **Onboarding, notifications & catalog (`#863`, `#865`, `#1056`–`#1057`, `#1061`, `#1063`, `#1066`, `#1073`, `#1114`, `#1144`, `#1155`):** Multi-device ready push, paced reconnect reminders, durable ready-email claims, and catalog `MachineTable` / `MachineDiagram` views.

---

## 2. Database migrations (`0073`–`0081`)

Apply before deploying (`wrangler d1 migrations apply tally-production --env production --remote`):

- `0073_sync_update_cursor.sql`
- `0074_store_lookups.sql`
- `0075_lookup_cleared.sql`
- `0076_picked_credit_review.sql`
- `0077_lookup_private_mark.sql`
- `0078_lookup_answers.sql`
- `0079_lookup_line_clear.sql`
- `0080_lookup_second_claims.sql`
- `0081_audit_integrity_and_indexes.sql`

---

## 3. Target Stack & Architecture Modernization (`codebase_architecture_audit`)

1. **Phase 1 (`9ad55058`) — Prune dead weight & simplify tooling:** Removed 36 legacy `proposals-*.tsx` files, `@xstate/effect`, `lemmascript`/Dafny CI, `tools/oxlint/anti-slop`, and `Temporal` (replaced with standard `Intl`/calendar helpers in `src/dates.ts`), keeping `pele` isolated as-is.
2. **Phase 2 (`633252ef`) — Standardize infra & frontend:** Replaced `cf` beta / `cloudflare.config.ts` / `wrangler.config.ts` with `wrangler.jsonc` (`--var "APP_VERSION:..."`), and migrated HTMX `4.0.0` to stable HTMX `2.0.11` + `idiomorph` `0.8.0` (`htmx:beforeSwap`, `hx-disabled-elt`, `hx-disable`, HTMX 2 events/`xhr`).
3. **Phase 3 (`ebfa9cd4`) — Plain TypeScript state machines:** Replaced `xstate@6.0.0-beta.1` with a compact `defineMachine` / `transition` helper in `src/machines/next.ts`.
4. **Phase 4 (`92714204`) — Plain TypeScript + Zod:** Removed `effect`; migrated boundary validation to Zod (`src/edge.ts`, `src/edge-kinds.ts`), rules to synchronous TypeScript (`src/rules/`), guarded saves (`src/db/guarded-save.ts`), and Plaid/lookup async calls to `AbortController` + `Result<T, E>`.
5. **Phase 5 (`204a93d2`) — Modularize & unify on Drizzle ORM:** Split `src/routes/{transactions,bills,settings}/`, `src/db/transactions/`, and `src/design-system/catalog/`; organized `src/views/` and `test/` by feature; removed all raw SQL from `src/routes/` and unified standard CRUD/reads on Drizzle ORM.
6. **Phase 6 — Agent docs, git cleanup & release prep:** Replaced `AGENTS.md` / `CLAUDE.md` with a concise ~90-line tool-agnostic guide pointing to 5 golden example files and `pele`, archived `docs/archive/decisions.md`, refreshed `ROADMAP.md`, pruned strictly-merged local branches, and prepared this release draft.
