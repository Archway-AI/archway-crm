# Changelog

All notable changes to Archway CRM (`Apache-2.0`) are documented here.

## [0.1.1] - 2026-12-22

### Fixed & Polished
- **Astro Public Buyer Portals (`apps/portals`)**: Moved portal styles out of Astro-scoped `<style>` into global `src/styles/portal.css` aligned with **Archway New v3** warm-paper & ink tokens; redesigned Buyer Quote Room (`/q/[token]` with subtotal/discount breakdown and zero-overflow mobile receipt view), tactile zero-JS time-slot selector on `/book/[token]`, wholesale application on `/apply/[token]`, and customer-facing portal hub on `/`.
- **Calm 4-Screen Daily Driver UI (`apps/app`, `packages/db`, `packages/cli`)**: Fixed 5-stage horizontal Pipeline layout and deal-card `<select>` clipping, fixed `company` pluralization (`Companies`) in Record 360 and repository fallbacks, moved internal Record IDs to a subtle footer row, switched prose fields from monospace to `Instrument Sans`, replaced `Live Postgres 18` badge with a calm live indicator, added empty-state handling for Agent & Flow awareness, and enriched `archway-crm seed` with open tasks and timeline activities.
- **Archway Flows Schema Parity (`packages/flow-extension`)**: Completed all 9 required `billing_attempt_failed` properties in `crm-renewal-risk-escalation.flow.json` for full parity with `subscriptions.manifest.json`.

## [0.1.0] - 2026-12-22

Initial open-source release covering the core engine, calm agent-first workspace, communications, public buyer portals, durable workers, and Archway Estate integrations.

### Added
- **Deterministic Rust/WASM Kernel (`crates/crm-kernel`, `packages/kernel-wasm`)**: Parameterized Filter AST → Postgres SQL compiler with team/territory visibility scoping, formula & Stage-Gate Blueprint / Validation Rule evaluator, fuzzy dedupe & 30-day decay relationship scorer, RFC 8785 canonical JSON digest, and raw-secret scanner.
- **Postgres 18 `FORCE ROW LEVEL SECURITY` Control & Data Plane (`sql/`, `packages/db`, `apps/api`)**: 33 tenant-isolated tables under fail-closed `FORCE RLS` (`crm_app`, `NOSUPERUSER NOBYPASSRLS`), zero runtime DDL, hybrid typed core + `crm_custom_records` + covering side-index (`crm_fi_point_cover_idx`), Atomic Composite `@refId` writes, External-ID & duplicate-safe Batch Upsert, Merge Redirects (`X-Merged-Into`), unlimited Property History, Versioned Quotes, Action Ledger v2 warrant gating, per-org quotas & rate limits, immutable Audit JSONL export, and `/v1/mcp`.
- **Calm 4-Screen Agent-First Daily Driver UI (`apps/app`, `DESIGN.md`)**: Next.js 16 + React 19 + `@archwayai/ui@0.12.0` featuring `/today` Action & Briefing Inbox (`<DecisionCard />`, `<ImpactPreview />`, `<DeclineReasonPicker />`, `<ExecutiveAwarenessList />`), `/pipeline` Focused Deal Board, `/records/[slug]/[id]` Universal 360 View (with Archway Estate 360 sidebar, Pre-Meeting Brief, and Transcript → CRM composer), `/directory/[slug]` NL-to-Filter-AST removable chips + CSV dedupe preview, `Cmd+K` Command Bar, and Console OIDC PKCE / standalone support.
- **3-Lane / 4-Adapter Communications (`packages/mail`)**: Lane 1 (`GmailWorkspaceAdapter`, `Microsoft365GraphAdapter`, `ImapSmtpAdapter`, `CloudflareBccAdapter`) with `metadata_only` privacy default, daily send caps, and consent blocks; Lane 2 (`Resend` + `Amazon SES`) with cold-outbound hard block and signed `Reply-To`.
- **Astro 5 Public Buyer Portals (`apps/portals`)**: Buyer Quote Room (`/q/[token]` + binary `%PDF-1.4` quote download), Turnstile-capable B2B Wholesale Application (`/apply/[token]`), and Public Meeting Scheduler (`/book/[token]`) backed by HMAC-signed portal tokens.
- **Durable Temporal Workers, AI Intelligence, Waterfalls & Incumbent Importers (`packages/workers`, `packages/cli`, `deploy/`)**: `mailboxSyncWorkflow`, `rottingDealSweepWorkflow`, `repCadenceWorkflow` (automatic stop-on-reply/consent/deal-closed/cap guards), `bulkCsvIngestWorkflow`, Transcript-to-CRM / Pre-Meeting Brief / `ai_magic` agents, point-in-time reconciled integer-cents Pipeline Waterfalls + DuckDB NDJSON snapshot export, one-click **Salesforce / HubSpot / Folk CRM** importers (`POST /v1/import/migrate`, `archway-crm import`), production Dockerfiles, `deploy/docker-compose.prod.yml`, and `backup.sh`.
- **Archway Estate Integrations (`packages/flow-extension`, `packages/semantic-layer`, `agent-pack/`)**: Verified `archway.flow-extension.v1` manifest + 3 starter Flow templates, `crm_revenue` Semantic Layer v3 group + live `/v1/analytics/revenue`, `connections-cdp` cohort adapter, and Commerce/Subscriptions/Helpdesk sync endpoints.
