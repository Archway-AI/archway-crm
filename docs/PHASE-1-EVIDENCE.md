# Phase 1 Verification Evidence — Calm 4-Screen Agent-First Daily Driver, Routing & CDP Bridge

Date: 2026-12-22
Repository: `/Users/archwayai/Projects/archwayai/archway-crm`

## Scope Delivered

### Wave 1.1 & 1.2 — Calm 4-Screen Agent-First Daily Driver UI (`apps/app`) + Design Spec (`DESIGN.md`)
- Built on **Next.js 16.4.6**, **React 19.3.0**, **Tailwind CSS 4.3.3**, and **`@archwayai/ui@0.12.0`** (`AppFrame`, `<DecisionCard />`, `<ImpactPreview />`, `<DeclineReasonPicker />`, `<ExecutiveAwarenessList />`, `<ReceiptAuditSection />`, `<AutonomyLadderBadge />`) with Archway New v3 semantic tokens (`Instrument Sans` + `Geist Mono`, `tabular-nums`, zero hardcoded hex, light/dark toggle).
- **Zero spreadsheet bloat, zero GUI schema click-ops builder.** Exactly 4 calm destinations + global `Cmd+K` Command Bar + slide-over Revenue Agent:
  1. **`/today`** (`TodayWorkspace`) — Action & Briefing Inbox: integer-cents Open Pipeline & Weighted Forecast KPIs, *Needs Your Decision* Action Ledger Decision Cards (versioned quotes + rotting deal alerts), 1-click task completion/creation, and read-only `<ExecutiveAwarenessList />`.
  2. **`/pipeline`** (`PipelineBoard`) — Focused Deal Board: stage columns + compact list toggle, integer-cents raw/weighted stage totals, Stage-Gate Blueprint badges, rotting indicators, and structured inline Stage-Gate Blueprint violation callouts (`422`) + Action Ledger warrant prompts (`403`).
  3. **`/records/[slug]/[id]`** (`Record360View`) — Universal metadata-driven 360 layout serving `deal`, `company`, `person`, and any GitOps custom object (`wholesale_contract`, `retainer`): Properties, Buying Committee roles, Warmest Intro score (`crm-kernel` 30-day decay), Versioned Quotes (`v1`, `v2`), chronological Timeline with quick log composer, and unlimited Property History + `<ReceiptAuditSection />`.
  4. **`/directory/[slug]`** (`DirectoryView` + `CsvImportDialog`) — Paginated directory across Deals, Companies, People (including plural Console deep-link aliases `/directory/companies`, `/directory/people`), Folk-style Curated Lists, and Custom Objects; **Natural Language → `crm-kernel` Filter AST** bar with removable chips (`×`) + AST inspector; and CSV Bulk Import modal with `crm-kernel` fuzzy dedupe preview.
- Server-side BFF proxy (`apps/app/src/app/api/crm/[...path]/route.ts`) keeps Bearer API tokens off the browser and falls back cleanly to a preview dataset when `CRM_API_URL` is unset.

### Wave 1.3 — Deterministic Routing, CSV Dedupe, `connections-cdp` Bridge & Verified Flows Templates
- **NL → `crm-kernel` Filter AST Compiler** (`packages/contracts/src/nl-filter.ts`) & **RFC-4180 CSV Parser** (`packages/contracts/src/csv.ts`) — zero raw SQL; 6/6 contract tests passing.
- **Phase 1 Backend Endpoints (`packages/db` + `apps/api`)**:
  - `GET /v1/metadata`, `GET /v1/today`, `GET /v1/pipelines/:slug/board`, `GET /v1/objects/:slug/records/:id/context`, `POST /v1/nl-filter`
  - `POST /v1/activities`, `POST /v1/tasks`, `PATCH /v1/tasks/:id`, `GET/POST/DELETE /v1/lists/*`
  - `POST /v1/bulk/csv` (dry-run `crm-kernel` fuzzy dedupe preview + transactional bulk ingest)
  - `POST /v1/routing/inbound` (domain/email normalization → `crm-kernel` fuzzy dedupe → account & parent account owner stickiness → `crm_teams` territory filter → deterministic round-robin → atomic Company/Person/Deal/Task upsert + `crm_lead_routed` event)
  - `POST /v1/cdp/cohort-sync` (`connections-cdp` `crm_list` destination adapter strictly enforcing `consent_state = 'withdrawn'` suppression)
- **3 Verified `archway.flows.definition.v1` Starter Templates** (`packages/flow-extension/templates/` + `GET /v1/extensions/templates`):
  - `crm-inbound-lead-routing.flow.json`
  - `crm-b2b-deal-to-quote.flow.json`
  - `crm-renewal-risk-escalation.flow.json`

## Verification Evidence

1. **Workspace Build, Typecheck & Invariants:**
   - `pnpm -r build && pnpm -r typecheck`: all 10 TypeScript packages (`contracts`, `flow-extension`, `kernel-wasm`, `mail`, `config`, `db`, `cli`, `mcp`, `api`, `app`) built and typechecked cleanly.
   - `node scripts/check-invariants.mjs`: `Invariants OK: SQL FORCE RLS + role checks, 0 enterprise dirs, 138 npm packages`.
2. **Archway Flows Live Validator & Dry-Run Proof:**
   - Validated `packages/flow-extension/crm.manifest.json` (`manifest_sha256: 6c6a521ff9cb7b336917d7a2bfa12c302fd4308ff529ff6b6bb9f9d19d066d37`, `findings: []`) and all 3 `*.flow.json` templates against `archway-flows`'s live `validateFlowDefinition`, Rust `validateFlow`, `validateFlowWithSchemas` (exact `toolDigest` pins), and `simulateFlowDryRun` (`finalStatus: 'succeeded'`, `executedExternalWrites: 0`).
3. **Production Next.js SSR Smoke Test (`scripts/smoke-ssr.mjs`):**
   - Verified HTTP `200`, `<html`, zero error boundaries, `x-content-type-options: nosniff`, and `x-frame-options: DENY` across `/api/health`, `/today`, `/pipeline`, `/directory/{deal,company,companies,person,people,lists,wholesale_contract}`, and `/records/{deal,company,person,wholesale_contract}/<id>`, plus 3 BFF proxy checks (`/api/crm/nl-filter`, `/api/crm/bulk/csv`, and `403 APPROVAL_REQUIRED` on negotiation stage transition).
4. **Live Postgres 18 `FORCE RLS` E2E Suite (`postgres:18-alpine` as least-privilege `crm_app`):**
   - All 9 backend package test suites passed (`0` failures, `0` warnings).
   - `Phase 0 Proving Flow`: PASS (`92.5 ms`).
   - `Phase 1 Live Postgres 18 FORCE RLS E2E`: PASS (`152.8 ms`) covering metadata, `/v1/today`, pipeline board rollups, deal + custom object 360, NL-to-Filter-AST execution through `crm_kernel.wasm`, CSV dedupe preview & bulk ingest, inbound lead routing (owner stickiness + round-robin + `crm_lead_routed` event), CDP cohort sync with consent withdrawal suppression, and strict cross-tenant `FORCE RLS` isolation (`org_p1_b` sees 0 records from `org_p1_a`).
