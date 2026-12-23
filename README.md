# Archway CRM

Archway CRM is an Apache-2.0, **agent-first, zero-data-entry B2B CRM** built for the Archway Estate and standalone open-source self-hosting. It runs on **Rust + WebAssembly (`crm-kernel`)**, **TypeScript + Hono**, **Postgres 18 (`FORCE ROW LEVEL SECURITY` across 44 tables)**, **Next.js 16**, **Astro 5**, **Temporal (MIT)**, **DuckDB**, **Cloudflare Email Routing**, **Archway Flows**, **Archway Connections**, **Archway Console OAuth 2.1**, and **Archway Action Ledger**.

## Live Production Surfaces

- **Workspace (Standalone + Archway Console SSO)**: `https://crm.archwayai.com`
- **Control Plane API, OpenAPI 3.1, Org-Scoped SSE & 25-Tool MCP**: `https://api.crm.archwayai.com` (`GET /v1/openapi.json`)
- **Public Buyer Portals (Quote Room + Checkout, Wholesale Form, Live Free-Busy Booking)**: `https://portals.crm.archwayai.com`

## Key Capabilities (`v0.8.0`)

- **Outbound Signed Webhooks & OpenAPI 3.1 (`GET /v1/openapi.json`)**: HMAC-SHA256 signed event delivery (`whsec_...`) with strict SSRF protection blocking loopback/RFC1918/metadata targets, exponential retry scheduling, dead-letter queue, and 1-click replay (`POST /v1/webhooks/deliveries/:id/replay`).
- **First-Class Agent Principals, Autonomy Ladders & Instant Kill Switch (`/governance`)**: Scoped agent API keys (`acrm_ag.<org>.<hex>`) verified strictly under `FORCE RLS`, per-agent tool allowlists, hourly mutation budgets, `shadow_mode` dry-run guard, graduation readiness telemetry, and a 1-click org-wide kill switch (`POST /v1/agents/kill-switch` returning immediate `403 AGENT_KILLED`).
- **25-Tool Risk-Tiered Governed MCP Server + 5 Live Resources + 4 Workflow Prompts (`/v1/mcp`)**: 13 read-only intelligence/forecast/memory/search/simulation tools, 9 audited standard writes (including `crm_add_deal_memory`, `crm_enrich_record`, `crm_classify_reply_intent`), and 3 fail-closed Action-Ledger-gated tools (`crm_issue_quote`, `crm_advance_deal_stage`, `crm_propose_merge`) plus live `crm://*` resources and workflow prompts.
- **Quarterly Forecasting, Rep Quotas, Multi-Touch Attribution, CPQ Catalog, Multi-Currency FX & Quote-to-Cash**: Commit / Best Case / Pipeline / Closed Won rollups with rep quota attainment and manager commit overrides (`Forecast` tab on `/pipeline`), BigInt integer-micros FX conversion (`crm_fx_rates`), CPQ product catalog + price books + volume tiers (`POST /v1/quotes/price-preview`), multi-touch revenue attribution (`GET /v1/analytics/attribution`), and post-e-sign ACH/card/PO checkout settlement (`POST /v1/public/quotes/:token/checkout`) inside the Astro Buyer Quote Room.
- **Two-Way Calendar Free-Busy, Record 360 Inline Email Composer, Document Vault, Waterfall Enrichment & Institutional Deal Memory**: Working-hours + buffer-aware live booking availability (`GET /v1/public/bookings/:token/slots`), consent-guarded Record 360 1:1 email composer, `crm_deal_documents` vault shared into Buyer Quote Rooms, `crm_account_memories` indexed directly in Hybrid RRF Search, and waterfall domain + live AI Gateway enrichment (`POST /v1/objects/:slug/records/:id/enrich`).
- **Universal AI Gateway, Durable Worker Runner, Declarative Playbooks, AI Shadow-Eval Harness & Cloudflare Signed-BCC Worker**: Multi-provider AI routing (Neon AI Gateway, OpenAI-compatible, Gemini, Anthropic) with fail-safe deterministic fallback, standalone durable worker (`deploy/Dockerfile.worker`), idempotent event-driven playbooks (`crm_playbook_runs`), deterministic vs live AI shadow-eval scorecard (`POST /v1/agents/eval` + `archway-crm eval`, hard 100% opt-out compliance gate), and production Cloudflare Email Routing Worker (`workers/bcc-router/`).

## Architecture & Docs

- [docs/RFC-PHASE-0.md](docs/RFC-PHASE-0.md) — Architecture RFC, empirical Spike S1/S2 validation evidence, hybrid custom-object engine, 3-lane/4-adapter email architecture, and Calm 4-Screen Agent-First UI plan.
- [DESIGN.md](DESIGN.md) — Archway New v3 Calm 4-Screen design system & component contract.
- [deploy/DEPLOY.md](deploy/DEPLOY.md) — Self-hosted single-host Docker Compose and multi-tenant Cloud (Vercel + Neon Postgres 18 + DigitalOcean App Platform + Console SSO) deployment guide.
- [CHANGELOG.md](CHANGELOG.md), [SECURITY.md](SECURITY.md) & [CONTRIBUTING.md](CONTRIBUTING.md) — Release history, security invariants, Apache-2.0 license allowlist, and contributor workflow.

## Workspace Layout

- `crates/crm-kernel` — Zero-I/O deterministic Rust core (`rlib` + `wasm32` `cdylib`): Filter AST to parameterized Postgres SQL compiler with team/visibility scoping, formula & Stage-Gate Blueprint evaluator, fuzzy dedupe & relationship scorer, RFC 8785 canonical digest, and raw-secret scanner.
- `packages/kernel-wasm` — Raw linear-memory WebAssembly loader for Node and browser (`@archwayai/crm-kernel-wasm`).
- `packages/contracts` — Browser-safe Zod contracts (`archway.crm.config.v1`, enterprise webhooks/agents/forecasting/CPQ/calendars/documents/memory/evals), NL-to-Filter-AST compiler, RFC-4180 CSV parser, incumbent CRM importers, plus `@archwayai/crm-contracts/server` (HMAC-signed portal tokens, binary PDF quote renderer, Console OIDC `RS256`/`ES256` JWKS verifier).
- `packages/db` & `sql/` — Postgres 18 `FORCE ROW LEVEL SECURITY` schema (`0001_init.sql`..`0006_state_of_the_art_crm.sql`, `setup-app-role.sql`, `setup-backup-role.sql` — **44 tenant-isolated tables**) with `pg@8.23` wire-protocol pipelining, hybrid RRF search (including institutional memory), zero-write simulation, enterprise webhooks/agents, forecasting/CPQ/FX, and workspace calendars/documents/memory.
- `packages/config` — `archway.crm.config.v1` config-as-code engine (`diff`, `plan`, `apply`, `$secretRef`, raw-secret scanner) and starter packs (`packs/`).
- `packages/mail` — Lane 1 4-adapter rep email sync & outreach (`GmailWorkspaceAdapter`, `Microsoft365GraphAdapter`, `ImapSmtpAdapter`, `CloudflareBccAdapter`) + Lane 2 transactional email (`Resend` + `Amazon SES` with cold-blast hard block).
- `packages/semantic-layer` — Archway Semantic Layer v3 `crm_revenue` extension group (`basis: 'business'`, explicit `additiveOver`) and integer-cents Pipeline Waterfall analytics.
- `packages/flow-extension` — `crm.manifest.json` (`archway.flow-extension.v1`) and 3 verified starter Flow templates (`templates/*.flow.json`).
- `packages/mcp` — 25-tool risk-tiered MCP server (`/v1/mcp` + stdio) with 5 live resources, 4 prompts, scoped agent principal enforcement, and Action Ledger v2 warrant gating.
- `packages/cli` — `archway-crm` CLI (`migrate`, `seed`, `validate`, `plan`, `apply`, `export`, `query`, `import`, `eval`).
- `packages/workers` — Durable worker runner (`runner.js`), Temporal workflows, Declarative Playbooks, Waterfall Enrichment, AI Shadow-Eval Harness, Transcript-to-CRM / Pre-Meeting Brief / `ai_magic`, and Reply-Intent Classification Agent.
- `workers/bcc-router` — Production Cloudflare Email Routing Worker forwarding signed BCC emails to `/v1/mail/inbound/bcc`.
- `agent-pack/` — Verified Archway Agent Pack (`AGENTS.md`, `permissions.json`, `mcp.json`, `config.json`, `archway.manifest.json`) aligned to all 25 MCP tools.
- `deploy/` — Non-root multi-stage Dockerfiles (`api`, `app`, `portals`, `worker`), `docker-compose.prod.yml`, `do-app.yaml`, `single-host/backup.sh`, and [deploy/DEPLOY.md](deploy/DEPLOY.md).
- `apps/api` — Hono HTTP control plane with Console OAuth 2.1 JWKS + scoped agent key auth, OpenAPI 3.1, org-scoped SSE, outbound webhooks, forecasting/CPQ, calendars/vault/memory, playbooks/evals, and `/v1/mcp`.
- `apps/app` — Calm Agent-First Daily Driver UI (Next.js 16 + React 19 + `@archwayai/ui`): `/today`, `/pipeline` (+ `Forecast`), `/records/[slug]/[id]` (+ Email Composer, Document Vault, Institutional Memory & Enrichment), `/directory/[slug]`, `/governance`, and `Cmd+K`.
- `apps/portals` — Astro 5 public buyer surfaces: Buyer Quote Room (`/q/[token]` + PDF + Shared Docs + Checkout), B2B Wholesale Application (`/apply/[token]`), and Live Free-Busy Meeting Scheduler (`/book/[token]`).

## Verification

```sh
pnpm install
pnpm run wasm:build
pnpm run verify
pnpm run test
```
