# Phase 4 Verification Evidence — AI Intelligence, Pipeline Waterfalls, SFDC/HubSpot/Folk Importers, Quotas & Quote PDF

Date: 2026-12-22
Repository: `/Users/archwayai/Projects/archwayai/archway-crm`

## Scope Delivered

### 1. Bounded AI Intelligence & Archway Estate 360 UI (`packages/workers/src/intelligence.ts`, `apps/app/src/components/Record360View.tsx`, `apps/api`)
- **Chat/Voice/Transcript-to-CRM (`POST /v1/agents/transcript`)**: Deterministically extracts summaries, action items, objections, budget, and stage/quote cues (with pluggable LLM extractor port). Low-risk notes and follow-up tasks land immediately; high-risk stage moves and quote drafts emit structured Action Ledger **Governed Proposals** without self-executing.
- **30-Minute Pre-Meeting Brief (`GET /v1/agents/brief/:slug/:id`)**: Synthesizes CRM 360 records, Buying Committee Warmest Intro scores, versioned quotes, Commerce B2B order events, Subscriptions renewal contracts, and Helpdesk VIP escalations into actionable talking points.
- **Declarative `ai_magic` Field Evaluation (`POST /v1/agents/magic-fields/:slug/:id`)**: Evaluates `field_type = 'ai_magic'` definitions with provenance-tagged `actor_kind = 'agent'` writes and immutable `crm_audit_events`.
- **UI Upgrades (`Record360View.tsx`)**: Added calm **Archway Estate 360** sidebar card, **Pre-Meeting Brief** drawer, and **Paste Call Notes → CRM** composer.

### 2. Point-in-Time Pipeline Snapshots & Exact Integer-Cents Waterfall (`sql/0004_phase4_scale_snapshots.sql`, `packages/semantic-layer/src/waterfall.ts`, `packages/db/src/phase4.ts`)
- Added `crm_pipeline_snapshots` and `crm_org_quotas` under fail-closed `ENABLE` + `FORCE ROW LEVEL SECURITY` (**33 tenant-isolated tables total**).
- Implemented `computePipelineWaterfall()` with strict integer-cents conservation (`beginning + new + expanded - contracted - closed_won - closed_lost === ending`, `reconciled: true`), live `POST /v1/analytics/snapshots`, `POST /v1/analytics/pipeline-waterfall`, and DuckDB/Parquet-ready `GET /v1/analytics/snapshots/export.ndjson`.

### 3. Salesforce / HubSpot / Folk CRM One-Click Migration Importers, Quotas, Audit JSONL, Turnstile & Quote PDF
- **Migration Importers (`packages/contracts/src/importers.ts`, `POST /v1/import/migrate`, `archway-crm import`)**: Normalizes Salesforce (`Account`, `Contact`, `Opportunity` preserving `__c` custom fields), HubSpot (`companies`, `contacts`, `deals`), and Folk CRM (`Groups` → `crm_lists` + `crm_list_entries`) exports.
- **Multi-Tenant Quotas & Rate Limits (`GET/PUT /v1/admin/quotas`)**: Per-org `max_records`, `max_mailboxes`, and sliding-window `api_rpm_limit` enforced fail-closed (`429 QUOTA_EXCEEDED` / `429 RATE_LIMIT_EXCEEDED`).
- **Immutable Compliance Export (`GET /v1/audit/export.jsonl`)**: Streams org-scoped `application/x-ndjson` `crm_audit_events` for SIEM ingestion.
- **Clean-Room Binary Quote PDF (`packages/contracts/src/quote-pdf.ts`, `GET /v1/public/quotes/:token/pdf`, `apps/portals/src/pages/api/quote-pdf/[token].ts`)**: Zero-dependency valid `%PDF-1.4` quote renderer downloadable straight from the Astro Buyer Quote Room.
- **Cloudflare Turnstile Gate**: Optional server-side Turnstile verification on `POST /v1/public/forms/:token/submit` (`403 TURNSTILE_REQUIRED` / `403 TURNSTILE_FAILED` fail-closed when configured).

## Verification Evidence

1. **`pnpm run verify` (all 13 projects):**
   - Builds & typechecks: 0 errors across all 13 workspace projects.
   - `scripts/check-invariants.mjs`: `Invariants OK` (all 33 Postgres `FORCE RLS` tables, 0 enterprise dirs, 422 npm packages).
   - `scripts/verify-estate-contracts.mjs`: `Estate Contracts OK (siblingFlowsVerified=true)`.
   - `scripts/smoke-ssr.mjs`: 13 Next.js routes + `/api/health` + 3 BFF proxy checks passed.
   - `scripts/smoke-portals.mjs`: 4 Astro GET pages + 3 POST buyer flows + binary `%PDF-1.4` Quote PDF + `/api/health` passed.
2. **Live Postgres 18 `FORCE RLS` E2E (`postgres:18-alpine`, least-privilege `crm_app`):**
   - All 11 backend packages passed (`0` failures, `0` warnings).
   - `Phase 0` (`201.5 ms`), `Phase 1` (`234.3 ms`), `Phase 2` (`265.7 ms`), `Phase 3` (`175.6 ms`), and `Phase 4` (`231.8 ms`) all passed, plus live CLI `migrate` + `import --source hubspot`.
