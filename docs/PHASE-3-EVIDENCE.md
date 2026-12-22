# Phase 3 Verification Evidence — Temporal Workers, Cadences, Deploy Kit, Seed CLI & Estate Contracts

Date: 2026-12-22
Repository: `/Users/archwayai/Projects/archwayai/archway-crm`

## Scope Delivered

### 1. Durable Temporal Workers & Cadences (`packages/workers`, `sql/0003_phase3_cadences.sql`, `apps/api`)
- Added `crm_cadence_runs` Postgres 18 table with fail-closed `ENABLE` + `FORCE ROW LEVEL SECURITY` and least-privilege `crm_app` grants (31 tenant-isolated tables total).
- Built `@archwayai/crm-workers` defining all 4 durable workflows on the `archway-crm-workers` Temporal task queue (`CRM_WORKFLOW_SPECS`):
  - `mailboxSyncWorkflow` (`runOrgMailboxSyncSweep`) — polls active Lane 1 adapters, enforces privacy tiers, deduplicates, refreshes Warmest Intro scores.
  - `rottingDealSweepWorkflow` (`runRottingDealSweep`) — idempotent rotting SLA scanner creating at most one open `[Rotting SLA]` `/today` task per rotting deal + emitting `crm_deal_rotting`.
  - `repCadenceWorkflow` (`enrollRepCadence`, `advanceRepCadenceStep`) — multi-step 1:1 Lane 1 outreach with automatic stop guards (`stopped_reply`, `stopped_consent`, `stopped_deal_closed`), daily-cap deferral (`deferred_daily_cap`), and Action Ledger warrant gate (`awaiting_approval`).
  - `bulkCsvIngestWorkflow` (`runChunkedCsvIngest`) — chunked transactional CSV ingest returning job IDs + downloadable RFC-4180 `errorCsv`.
- Wired `/v1/workers/specs`, `/v1/workers/rotting-sweep`, `/v1/cadences`, `/v1/cadences/enroll`, `/v1/cadences/:id/advance`, and `/v1/bulk/csv/chunked` into `apps/api`.

### 2. Production Deploy Blueprint & Enhanced `archway-crm` CLI (`deploy/`, `packages/cli`)
- Added multi-stage non-root production Dockerfiles (`deploy/Dockerfile.api`, `deploy/Dockerfile.app`, `deploy/Dockerfile.portals`), hardened `deploy/docker-compose.prod.yml` (zero weak secret defaults, loopback ports, `crm_app` runtime role), `deploy/single-host/backup.sh` (`crm_backup` read-only `pg_dump` + SHA-256), and `deploy/DEPLOY.md`.
- Extended `packages/cli` (`archway-crm`) with `migrate`, `seed` (provisions starter pack, companies, people, deals including a rotting SLA deal, quote, and live signed Quote Room / Wholesale Application / Booking portal links), `export`, and natural-language `query`.

### 3. Estate Contract Verifier & OSS v0.1.0 Release Prep
- Added `scripts/verify-estate-contracts.mjs` verifying `console-app.manifest.json`, `crm.manifest.json`, all 3 starter Flow templates (including live cross-repo verification against sibling `archway-flows`), `packages/semantic-layer`, and `agent-pack/`.
- Added `CHANGELOG.md`, `docs/OSS-RELEASE-CHECKLIST.md`, root `pnpm run verify`, and updated `.github/workflows/ci.yml`.

## Verification Evidence

1. **`pnpm run verify` (all 13 buildable projects):**
   - `pnpm -r build && pnpm -r typecheck`: 0 errors across all 13 projects (`api`, `app`, `portals`, `cli`, `config`, `contracts`, `db`, `flow-extension`, `kernel-wasm`, `mail`, `mcp`, `semantic-layer`, `workers`).
   - `scripts/check-invariants.mjs`: `Invariants OK` (all 31 Postgres `FORCE RLS` tables, 0 enterprise dirs, 422 npm packages).
   - `scripts/verify-estate-contracts.mjs`: `Estate Contracts OK (digest=095a55f2c689a846, siblingFlowsVerified=true)`.
   - `scripts/smoke-ssr.mjs`: 13 Next.js routes + `/api/health` + 3 BFF proxy checks passed.
   - `scripts/smoke-portals.mjs`: 4 Astro GET pages + 3 POST buyer flows + `/api/health` passed.
2. **Live Postgres 18 `FORCE RLS` E2E (`postgres:18-alpine`, least-privilege `crm_app`):**
   - All 11 backend packages passed (`0` failures, `0` warnings).
   - `Phase 0` (`133.7 ms`), `Phase 1` (`190.1 ms`), `Phase 2` (`280.1 ms`), and `Phase 3` (`171.7 ms` — idempotent rotting sweep, stop-on-reply/consent/deal-closed/approval-gated cadences, chunked CSV error CSV report, and cross-tenant `crm_cadence_runs` RLS isolation) all passed.
   - Live CLI E2E verified `archway-crm migrate`, `seed`, `export`, and `query deal "open deals > $25k"` end-to-end against Postgres 18.
