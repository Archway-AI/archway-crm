# Changelog

All notable changes to Archway CRM (`Apache-2.0`) are documented here.

## [0.1.0] - 2026-12-22

Initial open-source release covering the core engine, calm agent-first workspace, communications, public buyer portals, durable workers, and Archway Estate integrations.

### Added
- **Deterministic Rust/WASM Kernel (`crates/crm-kernel`, `packages/kernel-wasm`)**: Parameterized Filter AST → Postgres SQL compiler with team/territory visibility scoping, formula & Stage-Gate Blueprint / Validation Rule evaluator, fuzzy dedupe & 30-day decay relationship scorer, RFC 8785 canonical JSON digest, and raw-secret scanner.
- **Postgres 18 `FORCE ROW LEVEL SECURITY` Control & Data Plane (`sql/`, `packages/db`, `apps/api`)**: 31 tenant-isolated tables under fail-closed `FORCE RLS` (`crm_app`, `NOSUPERUSER NOBYPASSRLS`), zero runtime DDL, hybrid typed core + `crm_custom_records` + covering side-index (`crm_fi_point_cover_idx`), Atomic Composite `@refId` writes, External-ID & duplicate-safe Batch Upsert, Merge Redirects (`X-Merged-Into`), unlimited Property History, Versioned Quotes, Action Ledger v2 warrant gating, and `/v1/mcp`.
- **Calm 4-Screen Agent-First Daily Driver UI (`apps/app`, `DESIGN.md`)**: Next.js 16 + React 19 + `@archwayai/ui@0.12.0` featuring `/today` Action & Briefing Inbox (`<DecisionCard />`, `<ImpactPreview />`, `<DeclineReasonPicker />`, `<ExecutiveAwarenessList />`), `/pipeline` Focused Deal Board, `/records/[slug]/[id]` Universal 360 View, `/directory/[slug]` NL-to-Filter-AST removable chips + CSV dedupe preview, `Cmd+K` Command Bar, and Console OIDC PKCE / standalone support.
- **3-Lane / 4-Adapter Communications (`packages/mail`)**: Lane 1 (`GmailWorkspaceAdapter`, `Microsoft365GraphAdapter`, `ImapSmtpAdapter`, `CloudflareBccAdapter`) with `metadata_only` privacy default, daily send caps, and consent blocks; Lane 2 (`Resend` + `Amazon SES`) with cold-outbound hard block and signed `Reply-To`.
- **Astro 5 Public Buyer Portals (`apps/portals`)**: Buyer Quote Room (`/q/[token]`), B2B Wholesale Application (`/apply/[token]`), and Public Meeting Scheduler (`/book/[token]`) backed by HMAC-signed portal tokens.
- **Durable Temporal Workflows & Self-Hosting Kit (`packages/workers`, `packages/cli`, `deploy/`)**: `mailboxSyncWorkflow`, `rottingDealSweepWorkflow`, `repCadenceWorkflow` (automatic stop-on-reply, consent, deal-closed, and cap guards), `bulkCsvIngestWorkflow` with RFC-4180 error CSVs, `archway-crm migrate/seed/validate/plan/apply/export/query`, production Dockerfiles, `deploy/docker-compose.prod.yml`, and `backup.sh`.
- **Archway Estate Integrations (`packages/flow-extension`, `packages/semantic-layer`, `agent-pack/`)**: Verified `archway.flow-extension.v1` manifest + 3 starter Flow templates, `crm_revenue` Semantic Layer v3 group + live `/v1/analytics/revenue`, `connections-cdp` cohort adapter, and Commerce/Subscriptions/Helpdesk sync endpoints.
