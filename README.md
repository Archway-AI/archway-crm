# Archway CRM

Archway CRM is an Apache-2.0, **agent-driven, zero-data-entry B2B CRM** built for the Archway Estate and standalone open-source self-hosting. It runs on **Rust + WebAssembly (`crm-kernel`)**, **TypeScript + Hono**, **Postgres 18 (`FORCE ROW LEVEL SECURITY`)**, **Next.js 16**, **Astro 5**, **Temporal (MIT)**, **DuckDB**, **Archway Flows**, **Archway Connections**, **Archway Console OAuth 2.1**, and **Archway Action Ledger**.

## Live Production Surfaces

- **Workspace (Standalone + Archway Console SSO)**: `https://crm.archwayai.com`
- **Control Plane API, Org-Scoped SSE & 21-Tool MCP**: `https://api.crm.archwayai.com`
- **Public Buyer Portals (Quote Room, Wholesale Form, Booking)**: `https://portals.crm.archwayai.com`

## Key Capabilities (`v0.4.0`)

- **Universal AI Gateway / Frontier LLM Agent Routing**: Zero-dependency multi-provider AI client (`packages/workers/src/ai-gateway.ts`) supporting **Neon AI Gateway** (`NEON_AI_GATEWAY_BASE_URL` + `NEON_AI_GATEWAY_TOKEN`), **OpenAI / custom OpenAI-compatible gateways** (`CRM_AI_GATEWAY_URL` / `OPENAI_API_KEY`), **Google Gemini** (`GEMINI_API_KEY`), and **Anthropic** (`ANTHROPIC_API_KEY`) with automatic multi-provider failover and fail-safe deterministic fallback across Reply-Intent, Transcript-to-CRM, Pre-Meeting Brief, and `ai_magic` agents.
- **21-Tool Risk-Tiered Governed MCP Server (`/v1/mcp`)**: 11 read-only intelligence/search/simulation tools, 7 audited standard writes, and 3 fail-closed Action-Ledger-gated tools (`crm_issue_quote`, `crm_advance_deal_stage`, `crm_propose_merge`) with MCP tool annotations.
- **Autonomous Reply-Intent Classification Agent**: Classifies inbound buyer replies (`unsubscribe_optout`, `ready_to_sign`, `pricing_objection`, `procurement_handoff`, `timeline_delay`, `general_question`) across Lane 1 mailbox syncs and Cloudflare Signed-BCC capture; immediately enforces opt-out compliance (`consent_state = 'withdrawn'` + active cadences halted) and surfaces governed reply proposals onto `/today`.
- **Tenant-Isolated Hybrid Search (RRF)**: Combines PostgreSQL 18 `ts_rank_cd` FTS, `pg_trgm` trigram similarity, and deterministic 128-dim semantic cosine similarity via Reciprocal Rank Fusion (`POST /v1/search/hybrid`, MCP `crm_hybrid_search`, and live `Cmd+K` search) inside a single `BEGIN READ ONLY` `FORCE RLS` transaction.
- **Zero-Write Agent Simulation Sandbox**: `POST /v1/agents/simulate` (`stage_move`, `quote_issue`, `merge`) runs strictly inside `BEGIN READ ONLY` with exact Rust/WASM `crm-kernel` Stage-Gate Blueprints, integer-cents forecast deltas, live Action Ledger `?dryRun=true` policy evaluation, and an RFC 8785 `simulation_digest`.
- **Real-Time Org-Scoped SSE & 3-Second Stage-Gate Remediation**: Tenant-isolated `GET /v1/events/stream` pushes live quote acceptances, agent proposals, and stage transitions to `/today` and `/pipeline`, while `422` Stage-Gate Blueprint violations open an inline remediation form that saves missing exit-criteria fields and advances the deal in one click.
- **Enterprise & SMB Core Primitives**: External-ID Upsert, duplicate-safe bulk `UNNEST` Batch Upsert, Atomic Composite `@refId` writes, Stage-Gate Blueprints & Validation Rules, Merge Redirects (`X-Merged-Into`), unlimited Property History, Team/Territory Visibility, Versioned Quotes with PDF download, and one-click Salesforce / HubSpot / Folk CRM importers.

## Architecture & Docs

- [docs/RFC-PHASE-0.md](docs/RFC-PHASE-0.md) — Architecture RFC, empirical Spike S1/S2 validation evidence, hybrid custom-object engine, 3-lane/4-adapter email architecture, and Calm 4-Screen Agent-First UI plan.
- [DESIGN.md](DESIGN.md) — Archway New v3 Calm 4-Screen design system & component contract.
- [deploy/DEPLOY.md](deploy/DEPLOY.md) — Self-hosted single-host Docker Compose and multi-tenant Cloud (Vercel + Neon Postgres 18 + DigitalOcean App Platform + Console SSO) deployment guide.
- [CHANGELOG.md](CHANGELOG.md), [SECURITY.md](SECURITY.md) & [CONTRIBUTING.md](CONTRIBUTING.md) — Release history, security invariants, Apache-2.0 license allowlist, and contributor workflow.

## Workspace Layout

- `crates/crm-kernel` — Zero-I/O deterministic Rust core (`rlib` + `wasm32` `cdylib`): Filter AST → parameterized Postgres SQL compiler with team/visibility scoping, formula & Stage-Gate Blueprint / Validation Rule evaluator, fuzzy dedupe & relationship scorer, RFC 8785 canonical digest, and raw-secret scanner.
- `packages/kernel-wasm` — Raw linear-memory WebAssembly loader for Node and browser (`@archwayai/crm-kernel-wasm`).
- `packages/contracts` — Browser-safe Zod contracts (`archway.crm.config.v1`, queries, composite batches, quotes, routing, CDP cohort sync, mailboxes, portals, Estate mesh, reply-intent, hybrid search, simulation), NL-to-Filter-AST compiler, RFC-4180 CSV parser, incumbent CRM importers, plus `@archwayai/crm-contracts/server` (HMAC-signed portal tokens, binary PDF quote renderer, Console OIDC `RS256`/`ES256` JWKS verifier).
- `packages/db` & `sql/` — Postgres 18 `FORCE ROW LEVEL SECURITY` schema (`0001_init.sql`..`0005_agent_proposals_and_search.sql`, `setup-app-role.sql`, `setup-backup-role.sql` — **34 tenant-isolated tables**) with `pg@8.23` wire-protocol pipelining, hybrid RRF search, and zero-write simulation engine.
- `packages/config` — `archway.crm.config.v1` config-as-code engine (`diff`, `plan`, `apply`, `$secretRef`, raw-secret scanner) and starter packs (`packs/`).
- `packages/mail` — Lane 1 4-adapter rep email sync & outreach (`GmailWorkspaceAdapter`, `Microsoft365GraphAdapter`, `ImapSmtpAdapter`, `CloudflareBccAdapter` with `metadata_only` privacy default and daily send caps) + Lane 2 transactional email (`Resend` + `Amazon SES` with cold-blast hard block).
- `packages/semantic-layer` — Archway Semantic Layer v3 `crm_revenue` extension group (`basis: 'business'`, explicit `additiveOver`) and integer-cents Pipeline Waterfall analytics.
- `packages/flow-extension` — `crm.manifest.json` (`archway.flow-extension.v1`) and 3 verified starter Flow templates (`templates/*.flow.json`).
- `packages/mcp` — 21-tool risk-tiered MCP server (`/v1/mcp` + stdio) with Action Ledger v2 warrant gating & `?dryRun=true` policy client.
- `packages/cli` — `archway-crm` CLI (`migrate`, `seed`, `validate`, `plan`, `apply`, `export`, `query`, `import`).
- `packages/workers` — Durable Temporal workflows (`mailboxSyncWorkflow`, `rottingDealSweepWorkflow`, `repCadenceWorkflow`, `bulkCsvIngestWorkflow`), Transcript-to-CRM / Pre-Meeting Brief / `ai_magic` agents, and the Reply-Intent Classification Agent.
- `agent-pack/` — Verified Archway Agent Pack (`AGENTS.md`, `permissions.json`, `mcp.json`, `config.json`, `archway.manifest.json`) aligned to all 21 MCP tools.
- `deploy/` — Non-root multi-stage Dockerfiles (`api`, `app`, `portals`), `docker-compose.prod.yml`, `do-app.yaml`, `single-host/backup.sh`, and [deploy/DEPLOY.md](deploy/DEPLOY.md).
- `apps/api` — Hono HTTP control plane with Console OAuth 2.1 JWKS auth + standalone token mode, org-scoped SSE (`/v1/events/stream`), closed-loop quote/proposal/stage decisions, Hybrid RRF Search, Zero-Write Simulation, Estate Mesh webhooks, and `/v1/mcp`.
- `apps/app` — Calm 4-Screen Agent-First Daily Driver UI (Next.js 16 + React 19 + `@archwayai/ui` + Console OIDC PKCE & standalone mode): `/today`, `/pipeline`, `/records/[slug]/[id]`, `/directory/[slug]`, and `Cmd+K`.
- `apps/portals` — Astro 5 public buyer surfaces: Buyer Quote Room (`/q/[token]` + PDF), B2B Wholesale Application (`/apply/[token]`), and Public Meeting Scheduler (`/book/[token]`).

## Verification

```sh
pnpm install
pnpm run wasm:build
pnpm run verify
pnpm run test
```
