# AGENTS.md

This file provides guidance to Claude Code, Codex, and other AI agents when working with code in this repository.

## Related work

The data from this app eventually feeds the mandate registry (mandates.un.org, github.com/united-nations/mandates), though currently via an indirect path where the data is first published via DOCX documents, and these DOCX documents are then parsed in turn. This is because DGACM is also making minor changes in the workflow when working with the overall budget documents, which happens in DOCX and of which only a small part is covered by this tool, namely andate citations.

It is also related to the UN Digital Lbrary mirror (github.com/united-nations/documents), from where it can fetch up-to-date metadata on documents via the Postgres DB.

## What this app does

Internal UN tool for reviewing **mandates** in the Programme Budget. Entity reviewers log in, inspect the document citations ("mandates") backing each budget part of their entity, and record housekeeping decisions (keep / remove / etc.) plus comments. Decisions feed the next budget cycle. The active review cycle is **ppb2027** (submissions for PPB 2028). The previous **ppb2026** cycle (submissions for PPB 2027) is read-only.

## Commands

Package manager is **pnpm** (Node app) and **uv** (Python). Do not use npm/pip.

```bash
pnpm dev            # Next.js dev server
pnpm build          # production build
pnpm typecheck      # tsc --noEmit
pnpm lint           # eslint
pnpm format         # prettier --write on src/**
uv sync             # install Python deps for local analysis and DOCX extraction
```

There is no `pnpm test` script. Offline checks live in `scripts/verify-*.mjs` and `scripts/verify-*.cjs`: each runs real source against stubbed dependencies, with no database, and is run directly (`node scripts/verify-read-transport.mjs`). Verify changes with `pnpm typecheck`, `pnpm lint`, `pnpm build` and the checks for the code you changed. The Husky pre-commit hook (`.husky/pre-commit`) is commented out, so nothing runs automatically on commit.

## Architecture

The active application has three pieces:

- **Next.js** (`src/`) — control plane: auth, UI, orchestration, exports. Next.js 16 App Router + React 19.
- **Postgres** (Azure Flexible Server) — single source of truth.
- **Python** — local analysis and DOCX parsing/normalization (`python/`).

### Database access — raw `pg`

All DB access goes through the raw `pg` pool in [src/lib/db/db.ts](src/lib/db/db.ts): use `query()` and `transaction()`. The pool connects via Azure's built-in PgBouncer on port 6432 (transaction pooling mode); max 10 connections per Vercel function instance. Write parameterized SQL — no named prepared statements, which is also required for PgBouncer transaction pooling compatibility.

Postgres schemas:
- `mandates_housekeeping.*` — this app's own state (11 tables): `users`, `magic_tokens`, `allowed_domains`, `allowed_reviewers`, `mandate_decisions`, `mandate_comments`, `comment_reads`, `entity_review_mode`, `review_change_responses`, `document_metadata_fallback`, `docx_uploads`.
- `ppb2026.*` — shared upstream budget data this app reads: `source_document_citations`, `budget_documents`, `budget_document_versions`.
- `public.*`, `systemchart.*`, `digitallibrary.*` — shared reference data this app reads: `public.unified_documents` and `public.issuing_bodies` (document metadata and bodies), `systemchart.entities`, and `digitallibrary.*` (document versions, series and full text).

The upload UI and HTTP endpoint have been removed. Historical `docx_uploads` rows and stored files remain intact; see [docs/DOCX_UPLOAD.md](docs/DOCX_UPLOAD.md).

SQL schema and migrations live in [sql/](sql/) (`sql/schema/`, `sql/migrations/`). They are applied manually/externally — there is no migration runner in the app.

#### Which database a run may use

The platform has two databases on one server: `postgres` (live) and `mandates_housekeeping_staging` (staging). [src/lib/deployment/environment.ts](src/lib/deployment/environment.ts) decides which deployment a run is, and nothing else reads `VERCEL_ENV`:

- On Vercel, `VERCEL_ENV=production` is production; `preview` and `development` are staging.
- A local run sets `DEPLOYMENT_ENVIRONMENT=staging` in `.env` (its only allowed value). With neither variable set, the app refuses to start.
- `transaction()` in `db.ts` asks the server which database and role each transaction has, and refuses before running anything unless production is on `postgres` as `mandates_housekeeping_app`, or staging on `mandates_housekeeping_staging` as `mandates_housekeeping_staging_app`. A local script may read live only as the app role, inside `withReadOnlyDatabase`, on a read-only connection.
- Each call through `transaction()` sends exactly one SQL statement (the extended protocol refuses more).
- Staging's `AUTH_SECRET` begins `staging-`; production's must not.
- Staging is marked by an amber rail, "[Staging]" in titles and the sign-in email, `staging-` before download names, and a line inside Word and Excel files. Downloads go through `downloadResponse()` in [src/lib/deployment/download.ts](src/lib/deployment/download.ts); a client-side download names its file with `markDownloadName()`.
- `pnpm build` and the checks in a worktree with no `.env` pass placeholders: `DEPLOYMENT_ENVIRONMENT=staging`, `AUTH_SECRET=staging-placeholder`, and a `DATABASE_URL`.

In a git worktree, install with `HUSKY=0 pnpm install`, so husky does not write `core.hooksPath` into the shared git config.

#### Querying the DB from the shell

To run ad-hoc queries, use the **`DATABASE_URL_CLAUDE`** env var (not `DATABASE_URL`):

```bash
set -a; . ./.env; set +a
export PATH="/opt/homebrew/opt/libpq/bin:$PATH"   # psql is from brew libpq, not on default PATH
psql "$DATABASE_URL_CLAUDE" -c "..."
```

### Budget version scoping (critical gotcha)

`ppb2026.source_document_citations` holds citations for **multiple budget cycles**. Every citation query **must** be scoped to the selected version or rows from other cycles leak into the UI (e.g. entities appear twice). Always inline the predicate from [src/lib/db/budget-version.ts](src/lib/db/budget-version.ts) (`versionPredicateSql(alias)`, `CURRENT_BUDGET_VERSION`) into citation `WHERE` clauses. `CURRENT_BUDGET_VERSION` is the default active cycle (`ppb2027`); the selected cycle may differ.

### Code organization — feature-first under `src/features/`

The app is organized by feature, each holding `actions/` (`"use server"` server actions), `services/` (pure data/business logic, called from server components and actions), and `ui/` (client components).

- `src/features/auth/` — magic-link auth, session, mail.
- `src/features/mandates/` — the core domain. Subfolders: `services/` (`data-service.ts`, `reference-data.ts`, `mandate-warnings.ts`, `age-indicator.ts`, `decision-reasons.ts`), `services/documents/` (metadata, versions, newer-version detection), `services/export/` (DOCX/Excel/applied-state export), `actions/` (decisions, comments, review-mode, review-baselines, realtime).

`src/components/` holds shared/page components; `src/components/ui/` is shadcn/ui primitives (never edit these directly — compose around them). `src/app/` is App Router routes. `src/lib/` holds db, theme, constants, utils.

> ⚠️ [docs/STRUCTURE.md](docs/STRUCTURE.md) and [docs/DATA.md](docs/DATA.md) describe an older `src/lib/services/` layout and a `housekeeping-actions.ts` monolith. That refactor is **done** — code now lives under `src/features/mandates/`. Trust the actual tree over those docs.

### Auth

Custom magic-link auth — no third-party auth library.
- Login is restricted to email domains listed in the `allowed_domains` table.
- Reviewer access comes solely from `allowed_reviewers`, regardless of the user’s selected entity. Reviewers may review/comment across entities; only entity members may edit primary submissions. Shared rules live in `src/features/auth/permissions.ts`.
- A magic token is emailed (SMTP via nodemailer), exchanged for an HMAC-signed session cookie (`auth_session`).
- Route protection is in [src/proxy.ts](src/proxy.ts) — this is Next.js 16's renamed middleware (`proxy`, not `middleware`). It verifies the cookie via Web Crypto and redirects unauthenticated users to `/about`. Public paths: `/login`, `/verify`, `/about`.

### Realtime

No websockets. Collaboration is **polling-based**: [src/hooks/useRealtimeDecisions.ts](src/hooks/useRealtimeDecisions.ts) polls the authenticated `/api/review/realtime` endpoint (~30s) to sync other reviewers' decisions and review-mode status.

### API routes

Used only where App Router needs a real HTTP endpoint (see [src/app/api/README.md](src/app/api/README.md)): `/api/export/...` for file downloads and authenticated, read-only `/api/review/[resource]` endpoints for cancellable reads outside the server-action queue. Mutations use server actions; page data uses server components.

### Python

Local analysis and DOCX extraction scripts live in `python/`: `llm_relevance.py` uses Azure OpenAI, `analysis.py` performs local analysis, and `ppb_extraction/` parses PPB DOCX into per-entity data. Run them with `uv run`.

The unused DOCX ingestion worker, deployment workflow, and workspace configuration have been removed. There is no background upload/ingestion service.

## Conventions

- TypeScript strict mode; avoid `any`. Define explicit prop/action/API types (`src/types/`).
- Prefer Server Components; add `"use client"` only for interactive parts.
- Data fetching, calculations, and processing belong in `services/` (and server `actions/`), **not** in components.
- shadcn/ui: add components with `npx shadcn@latest add <component>`; compose around `components/ui/` primitives rather than editing them.
- Styling: Tailwind CSS **v4** (use current v4 syntax, not v3). Theme tokens and the UN color palette (esp. `un-blue`) live in [src/lib/theme.ts](src/lib/theme.ts); prefer them.
- Design: left-align, minimal, clear visual hierarchy.
- Secrets via `.env` / `process.env` only (see `.env.example`: `DEPLOYMENT_ENVIRONMENT`, `DATABASE_URL`, `AUTH_SECRET`, SMTP, Azure OpenAI).
- Don't create parallel infrastructure or hardcode where a global/shared solution exists.
