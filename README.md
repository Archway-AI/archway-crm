# Archway CRM

[![CI](https://github.com/Archway-AI/archway-crm/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Archway-AI/archway-crm/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Live Demo](https://img.shields.io/badge/Live_Demo-crm.archwayai.com-0d9488.svg)](https://crm.archwayai.com)
[![PostgreSQL 18](https://img.shields.io/badge/PostgreSQL-18_FORCE_RLS-336791.svg)](docs/database.md)
[![Rust / WASM](https://img.shields.io/badge/Kernel-Rust_%2F_WASM-dea584.svg)](crates/crm-kernel)

Archway CRM is an Apache-2.0, self-hosted B2B CRM built on Rust and WebAssembly (`crates/crm-kernel`), TypeScript and Hono, PostgreSQL 18 with `FORCE ROW LEVEL SECURITY` across 93 tenant tables, Next.js 16, Astro 5, and optional Temporal. Every query compiles through the Rust and WASM kernel with zero raw SQL interpolation. Every tenant table fails closed under the least-privilege `crm_app` role, and every high-risk AI action requires an explicit approval warrant.

[![Archway CRM interactive buyer quote portal](docs/assets/crm-deal-room-portal.png)](https://portals.crm.archwayai.com/q/demo)

## Quickstart

Install Docker and OpenSSL, then clone the repository and start the self-hosted stack with a seeded B2B workspace (`org_demo`). See [database bootstrap timing](docs/database.md#database-bootstrap-timing) for measured install times and timing instructions.

```sh
git clone https://github.com/Archway-AI/archway-crm.git
cd archway-crm
./deploy/single-host/up.sh --seed
```

`./deploy/single-host/up.sh --seed` generates random local secrets in `deploy/.env` (mode `0600`), including `ARCHWAY_CRM_SESSION_SECRET`, `CRM_VAULT_MASTER_KEY`, `CRM_PORTAL_SIGNING_SECRET`, and `CRM_REPLY_SIGNING_SECRET`, with `ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL=0`. It runs migrations `0001` through `0029` as `crm_admin` to provision the least-privilege `crm_app` role (`NOSUPERUSER NOBYPASSRLS`), seeds the default `b2b-core` SaaS workspace (companies, people, deals, subscriptions, quotes, and signed buyer portal links) as `crm_app`, and starts `crm-api`, `crm-worker`, `crm-app`, and `crm-portals`. Pass `--pack b2b-wholesale-commerce` or `--pack agency-partnerships` to `archway-crm seed` for optional vertical starter packs. Pass `--profile temporal` to Docker Compose to start the optional local Temporal dev server.

Open the local endpoints after boot:

- Operator workspace at `http://127.0.0.1:3020/today` (first visit opens `/sign-in` to create the initial local admin account)
- Interactive OpenAPI 3.1 explorer at `http://127.0.0.1:4201/v1/docs`
- Public buyer portals at `http://127.0.0.1:4321/`
- Temporal UI at `http://127.0.0.1:8233/` (optional, when started with `--profile temporal`)

Query the seeded companies over the `/v1/mcp` JSON-RPC 2.0 endpoint:

```sh
TOKEN=$(awk -F= '/^ARCHWAY_CRM_TOKEN=/{print $2}' deploy/.env)
curl -fsS http://127.0.0.1:4201/v1/mcp \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"crm_query_records","arguments":{"object":"company","compact":true,"limit":5}}}'
```

To query the same companies from Python, follow the [Python SDK quickstart](packages/sdk-python/README.md#install).

To verify both the API and the `/today` workspace in one command, run `node --env-file=deploy/.env scripts/smoke-standalone.mjs`.

Stop the local stack:

```sh
docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml down
```

## Local development

Run the services directly with Node 24, pnpm 10+, Rust, and local PostgreSQL 18 (`127.0.0.1:5441`):

```sh
pnpm install --frozen-lockfile
cp .env.example .env
docker compose up -d postgres
pnpm run wasm:build
pnpm run build
set -a && source .env && set +a
node packages/cli/dist/index.js migrate --database-url "$POSTGRES_ADMIN_URL" --app-password "$CRM_APP_PASSWORD"
node packages/cli/dist/index.js seed --database-url "$DATABASE_URL" --org "$ARCHWAY_CRM_ORG_ID"
pnpm run dev
```

Start individual services with `pnpm run dev:api`, `pnpm run dev:worker`, `pnpm run dev:app`, or `pnpm run dev:portals`.

Run the verification suite and Python SDK tests:

```sh
pnpm run verify
pnpm run test
PYTHONPATH=packages/sdk-python python3 -m unittest discover -s packages/sdk-python/tests -v
```

## Solo-founder GTM compatibility

This table compares what Archway CRM ships today against common solo-founder GTM stacks (HubSpot, Attio, Apollo, and Folk).

| Workflow | What ships in Archway CRM today | Scope notes and prerequisites |
| --- | --- | --- |
| Prospecting and enrichment | Enrichment waterfall across Apollo, People Data Labs, Clearbit and Breeze, live domain fetch, and custom webhooks, plus Apollo people prospecting search and CSV import (`salesforce`, `hubspot`, `folk`, `attio`, `apollo`). | Bring your own Apollo API key (`$secretRef`) for Apollo enrichment and prospecting search. No built-in proprietary B2B contact database is bundled. |
| Connectors and data sync | Native Slack connector (Block Kit deal alerts, meeting briefs, and interactive approvals), native Stripe webhook verification, outbound MCP connectors, and DuckDB-compatible NDJSON snapshot exports. | Segment, Intercom, and Snowflake ship as connector catalog recipes backed by signed webhooks and NDJSON exports rather than proprietary vendor sync daemons. |
| Browser clipping | Zero-dependency Manifest V3 Chromium Browser Clipper (`apps/extension`) with DOM extraction for LinkedIn profiles, LinkedIn company pages, Gmail threads, and arbitrary web pages. | Clips over `/v1/mcp` (`crm_clip_upsert`) with duplicate lookup and Record 360 sidebar. |
| Quotes, CPQ, and buyer rooms | Multi-pipeline CPQ quotes with BigInt FX, volume tiers, multi-page Unicode Quote PDFs, and signed Buyer Deal Rooms (`/q/`, `/apply/`, `/book/`, `/estimate/`). | Buyer rooms run on `apps/portals` (`@astrojs/node`) and verify HMAC-signed tokens minted with `CRM_PORTAL_SIGNING_SECRET`. |
| Email deliverability and sync | AWS SES SigV4 and Resend transactional mail with bounce suppression and RFC 8058 one-click unsubscribe, plus Gmail, Microsoft 365, IMAP/SMTP, and Cloudflare BCC rep mailboxes. | Bulk marketing campaigns stay out of scope (transactional Lane 2 blocks cold outbound). New single-host installs start with `CRM_DISABLE_AUTOMATED_OUTBOUND=1`. |
| Auth, SSO, and AI approvals | Built-in standalone email and password sign-in with first-run admin setup at `/sign-in`, scrypt password hashes (`crm_local_users`), AES-256-GCM encrypted `HttpOnly` sessions (`ARCHWAY_CRM_SESSION_SECRET`), and SCIM deactivation enforcement. Standalone mode also runs `PostgresLocalActionLedger` (`crm_local_warrants`) to issue single-use, target-bound local approval warrants for `closed_won` moves, quote sends, and destructive pipeline edits, or pairs with Archway Console OAuth 2.1 PKCE and Archway Action Ledger (`ARCHWAY_ACTION_LEDGER_URL`). | Keep `ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL=0` in production. The Enterprise SSO panel manages the SAML and OIDC provider directory; interactive browser SAML and OIDC SSO runs via Archway Console or external reverse-proxy SSO. |

## Architecture

```mermaid
flowchart LR
  APP["Operator App (Next.js 16, :3020)"] --> API["Control Plane API (Hono, :4201)"]
  PORTALS["Buyer Portals (Astro 5, :4321)"] --> API
  AGENTS["AI Agents, CLI and SDKs (/v1/mcp)"] --> API
  API --> KERNEL["crm-kernel (Rust / WASM)"]
  API --> PG[("PostgreSQL 18 (93 FORCE RLS tables)")]
  API --> LEDGER["Approval Gate (Local PG or Action Ledger warrants)"]
  WORKER["Background Worker (PostgreSQL polling)"] --> PG
  WORKER --> MAIL["Mail and Sync (Gmail, M365, IMAP, Resend, SES)"]
  PG -.-> EXPORT["NDJSON Snapshots (DuckDB / Parquet export)"]
```

## Live preview

- Operator workspace at `https://crm.archwayai.com`
- Control plane API, A2A Agent Card (`/v1/agent-card.json`), `llms.txt` (`/v1/llms.txt`), `llms-full.txt` (`/v1/llms-full.txt`), interactive OpenAPI explorer (`/v1/docs`), OpenAPI 3.1 JSON (`/v1/openapi.json`, 216 paths and 271 operations), SSE stream, and 94-tool MCP server at `https://api.crm.archwayai.com`
- Public buyer portals at `https://portals.crm.archwayai.com` (`/q/[token]`, `/apply/[token]`, `/book/[token]`, `/estimate/[token]`)

## Capabilities

- **Default-deny 94-tool MCP server, multi-agent coordination, and SDKs.** `/v1/mcp` exposes 94 tools (9 warrant-gated), 6 `crm://*` resources, and 4 workflow prompts. Mint scoped agent keys (`acrm_ag.<org>.<hex>`) with exact-name tool allowlists (zero tools until granted, with persistent writes routed through `/v1/mcp`), claim per-record leases (`crm_claim_record`), log cross-bot handoffs (`crm_log_handoff`), enforce hourly mutation budgets, and integrate with `@archwayai/crm-sdk` or `packages/sdk-python`.
- **Middle-out GTM capture router, GitOps config, and commercial safety.** Capture inbound leads from [acquisition feeds](docs/GTM-CAPTURE.md) via `POST /v1/gtm/capture` with immutable origin-bucket locking, deterministic `Idempotency-Key` and `submission_id` deduplication, consumer-domain protection (`gmail.com`, `hey.com`, `pm.me`), `LOW`, `MID`, and `HIGH` motion-lane routing, 4-field closed-deal return strokes, and version-controlled GTM config (`export`, `diff`, `apply`). Commercial eligibility checks pause outbound sequences for existing customers and accounts with unresolved critical support escalations, paired with `CRM_DISABLE_AUTOMATED_OUTBOUND=1` and `CRM_SHADOW_MODE=1`.
- **Multi-pipeline customization, Stage-Gate Builder, and governed agent authoring.** Create multiple pipelines with starter templates (New Business, Renewals and Expansion, Partner Channel, and Wholesale and Enterprise), edit stages with probabilities, rotting SLAs, and Stage-Gate Blueprints from `/pipeline`, `/catalog`, `/ask`, CLI, SDKs, or MCP, transfer deals across pipelines atomically, and protect destructive edits behind workspace policies and approval warrants.
- **Full-screen streaming Ask and Act (`/ask`) and governed AI backfill.** Run persisted multi-turn Ask threads with SSE token streaming, live CRM tool calls, inline sortable tables, inline SVG charts, chat-proposed schema updates, and warrant-gated batch AI field backfills under human RBAC enforcement.
- **Dense semantic embeddings and Hybrid RRF search.** Store normalized `real[]` embeddings in `crm_semantic_embeddings` with pure PostgreSQL 18 SQL `crm_cosine_similarity` (zero extension dependency), with support for OpenAI, OpenRouter, and Gemini `/v1/embeddings` plus a deterministic 256-dimension fallback.
- **Revival radar, buying-committee threading gaps, and knowledge dreaming.** Detect closed-lost deals entering their revival window, flag single-threaded high-value deals missing buying-committee roles, queue warm drafts directly into `/today`, synthesize recurring GTM learnings into `knowledge/workspace/gtm-learnings.md` with diff preview and human approval, generate zero-PII quarterly Evidence Drops, and run 3-step buyer journey simulations.
- **Knowledge and skills virtual filesystem and per-user memory.** Manage sales skills and workspace docs standalone at `/v1/filesystem/*` with private cross-chat memory (`crm_user_agent_memories`), or pair with an external `archway.kb.v1` knowledge server.
- **Native Slack connector and interactive approvals.** Deliver Block Kit meeting briefs, deal alerts, and interactive Approve and Reject cards verified with per-org derived HMAC-SHA256 signing secrets, `hooks.slack.com` host pinning, `team_id` binding, and replay deduplication.
- **Enrichment waterfall and relationship intelligence.** Chain Apollo, People Data Labs, Clearbit and Breeze, and custom webhook enrichers with SSRF guards and auto-enrich on create. Compute 0 to 100 recency-decayed relationship strength scores, median reply hours, 30-day trends, and warm-intro team paths excluding `private` activities.
- **Spreadsheet-grade Directory, custom Record 360 layouts, and collaborative Inbox 2.0.** Resize columns, pin primary columns, navigate grids with Arrow and Enter keys, customize per-object Record 360 layouts with account GTM journey briefs, manage shared inbox triage with private `@mention` notes and AI Copilot reply drafts, and run opt-in open and click tracking with Sequence A/B variants and multi-inbox rotation.
- **Interactive SVG analytics, forecasting, CPQ, and Buyer Deal Rooms.** Build multi-tab dashboards with `line`, `area`, `stacked_bar`, `bar`, `funnel`, and `pivot` SVG charts, time buckets, RBAC-scoped cross-object Company joins, `win_rate`, quarterly forecasts, multi-touch attribution, CPQ quotes with BigInt FX and multi-page Unicode Quote PDFs, DuckDB-compatible NDJSON snapshot exports, and live Buyer Quote Rooms and Pricing Estimators (`apps/portals`).
- **Chromium Browser Clipper extension (`apps/extension/`).** Clip Gmail threads, LinkedIn profiles, and company pages into Archway CRM over `/v1/mcp` (`crm_clip_upsert`) from a zero-dependency Apache-2.0 Manifest V3 popup and sidepanel.
- **Enterprise standalone administration.** Configure hierarchical sales teams, round-robin territory auto-assignment rules, custom RBAC policies, three-channel governance matrices, reversible soft-delete restore, SAML and OIDC SSO provider records, RFC 7643 and 7644 SCIM 2.0 provisioning (`crm_scim_*`), and a 6-app connector catalog (Stripe, Linear, Slack, Segment, Intercom, Snowflake).

## Documentation

- [docs/database.md](docs/database.md) explains PostgreSQL 18 `FORCE ROW LEVEL SECURITY` across 93 tenant tables, migrations `0001` through `0029`, and least-privilege role separation.
- [deploy/DEPLOY.md](deploy/DEPLOY.md) explains single-host Docker Compose self-hosting and cloud deployment on Vercel, Neon, and DigitalOcean.
- [docs/GTM-CAPTURE.md](docs/GTM-CAPTURE.md) and [docs/LEAD-EVENTS.md](docs/LEAD-EVENTS.md) cover inbound lead capture, routing, GTM scores, and web form subscriptions.
- [docs/RFC-PHASE-0.md](docs/RFC-PHASE-0.md) covers architecture, spike results, custom objects, and email lanes.
- [DESIGN.md](DESIGN.md) defines design tokens and component rules.
- [docs/OSS-RELEASE-CHECKLIST.md](docs/OSS-RELEASE-CHECKLIST.md) tracks open-source release verification gates.
- [CHANGELOG.md](CHANGELOG.md), [SECURITY.md](SECURITY.md), [CONTRIBUTING.md](CONTRIBUTING.md), and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) cover release history, security boundaries, contributor rules, and community standards.

## Workspace packages

- `crates/crm-kernel` compiles Filter ASTs to parameterized PostgreSQL SQL, evaluates Stage-Gate Blueprints and formulas, scores dedupe and relationship warmth, computes RFC 8785 digests, and scans for raw secrets.
- `packages/kernel-wasm` loads the WebAssembly build of `crm-kernel` in Node and browsers.
- `packages/contracts` holds Zod request schemas, natural-language filter parsing, CSV and incumbent CRM importers, signed portal tokens, multi-page Unicode quote PDF rendering, and OIDC JWT verification.
- `packages/db` and `sql/` contain migrations `0001` through `0029` (93 `FORCE RLS` tables), least-privilege role setup, standalone auth and local warrant tables, 1-RTT CTE repositories, multi-pipeline administration, commercial eligibility lookups, hybrid RRF and semantic search, zero-write simulation, multi-agent leases, webhooks, RBAC, forecasting, CPQ, calendars, documents, and enterprise admin repositories.
- `packages/config` plans and applies `archway.crm.config.v1` starter packs with `$secretRef` validation.
- `packages/mail` implements 4 rep email adapters (Gmail, Microsoft 365, IMAP/SMTP, Cloudflare BCC) and 2 transactional transports (Resend, Amazon SES SigV4) with cold-outbound blocking.
- `packages/semantic-layer` exports the `crm_revenue` metrics group, integer-cents Pipeline Waterfall analytics, and DuckDB-compatible rollup SQL.
- `packages/flow-extension` ships the workflow extension manifest and 3 starter automation templates.
- `packages/mcp` runs the 94-tool JSON-RPC 2.0 MCP server and Action Ledger v2 client.
- `packages/sdk` exports `@archwayai/crm-sdk` (typed TypeScript client with automatic `Idempotency-Key` retries, agent budget tracking, and HMAC-SHA256 webhook signature verification).
- [`packages/sdk-python`](packages/sdk-python/README.md) exports the zero-dependency Python 3.10+ `archway-crm` SDK for core, v2.4, v2.5 multi-pipeline, and GTM Command Center routes.
- `packages/cli` provides `archway-crm` commands (`migrate`, `seed`, `import`, `validate`, `plan`, `apply`, `export`, `query`, `ask`, `fs`, `pipelines`, `gtm`, `eval`, `mcp-stdio`). All API commands default to `http://127.0.0.1:4201`.
- `packages/workers` runs the durable worker loop, execution-time commercial eligibility and outbound interlock checks, Temporal workflow specs, Ask v2.4, field backfills, dense embeddings, Slack connector, enrichment waterfalls, relationship intelligence, email tracking, enterprise admin, playbooks, reply-intent classification, transcript extraction, meeting prep, and AI shadow evaluations.
- `workers/bcc-router` forwards signed BCC mail from Cloudflare Email Routing to `/v1/mail/inbound/bcc`.
- `agent-pack/` bundles the verified `AGENTS.md`, `permissions.json`, `mcp.json`, `config.json`, and `archway.manifest.json`.
- `apps/api` serves the Hono control plane API on port `4201`.
- `apps/app` serves the Next.js 16 operator app (`/ask`, `/today`, `/pipeline`, `/inbox`, `/directory/[slug]`, `/records/[slug]/[id]`, `/reports`, `/catalog`, `/governance`) on port `3020`.
- `apps/portals` serves the Astro 5 buyer portals (`/q/[token]`, `/apply/[token]`, `/book/[token]`, `/estimate/[token]`) on port `4321`.
- `apps/extension` builds the zero-dependency Apache-2.0 Manifest V3 Chromium Browser Clipper extension.
