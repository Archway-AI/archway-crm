# Archway CRM

[![CI](https://github.com/Archway-AI/archway-crm/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Archway-AI/archway-crm/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Live Demo](https://img.shields.io/badge/Live_Demo-crm.archwayai.com-0d9488.svg)](https://crm.archwayai.com)
[![PostgreSQL 18](https://img.shields.io/badge/PostgreSQL-18_FORCE_RLS-336791.svg)](docs/database.md)
[![Rust / WASM](https://img.shields.io/badge/Kernel-Rust_%2F_WASM-dea584.svg)](crates/crm-kernel)

Archway CRM is a self-hosted, extensible, agent-native B2B CRM on Postgres for technical founders. Own your customer data and run your sales pipeline with AI you control under a clean-room Apache-2.0 license with zero `ee/` paywalls and no Redis, Kafka, or Temporal requirement.

Record-view filters compile through a Rust and WebAssembly kernel (`crates/crm-kernel`) to parameterized SQL across 94 forced-RLS PostgreSQL 18 tables (`sql/0001` through `sql/0031`), while application repositories execute parameterized queries directly under the least-privilege `crm_app` role (`NOSUPERUSER NOBYPASSRLS`). A default-deny 94-tool MCP server gates high-risk agent writes behind single-use approval warrants, paired with durable PostgreSQL `Idempotency-Key` receipts, Buyer Deal Rooms, durable cadence dispatch claims, non-destructive CSV migrations with Attio and Apollo UI presets, full filtered streaming CSV export, two-step BYO Apollo prospecting, and an Apache-2.0 Manifest V3 Chrome Clipper.

<table>
  <tr>
    <td><img src="docs/assets/crm-today-workspace.png" alt="Archway CRM Today workspace with pending quote approval and rotting deal SLA alerts" width="100%" /><br /><sub><strong>Today workspace (<code>/today</code>).</strong> Pending quote approvals, rotting deal SLAs, and daily tasks.</sub></td>
    <td><img src="docs/assets/crm-pipeline-board.png" alt="Archway CRM B2B Sales pipeline board with stage probabilities and rotting indicators" width="100%" /><br /><sub><strong>Pipeline board (<code>/pipeline</code>).</strong> Weighted forecast, stage probabilities, and rotting SLA flags.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/assets/crm-directory-companies.png" alt="Archway CRM Companies directory with saved views, filters, import, and export" width="100%" /><br /><sub><strong>Companies directory (<code>/directory/company</code>).</strong> Spreadsheet grid, saved views, and CSV import.</sub></td>
    <td><img src="docs/assets/crm-ask-workspace.png" alt="Archway CRM Ask workspace with inline deal table, SVG pipeline chart, and human approval gate" width="100%" /><br /><sub><strong>Ask and Act (<code>/ask</code>).</strong> Grounded answers, inline SVG charts, and approval-gated actions.</sub></td>
  </tr>
</table>

[![Archway CRM interactive buyer deal room and quote portal](docs/assets/crm-deal-room-portal.png)](https://portals.crm.archwayai.com/q/demo)

**Can two agents work on one deal?** [Run the handoff example](examples/deal-handoff.md) to see two scripted clients race for a claim, hand off the review, and find a missing close date before a proposed stage change. The example uses the CRM API and PostgreSQL 18. No model account or Console is required.

## Quickstart

Install Docker and OpenSSL, then clone the repository and start the self-hosted stack with a seeded B2B SaaS workspace (`org_demo`). See [database bootstrap timing](docs/database.md#database-bootstrap-timing) and [runtime benchmarks](docs/BENCHMARKS.md) for measured loopback HTTP, PostgreSQL 18, and Rust/WASM latency.

```sh
git clone https://github.com/Archway-AI/archway-crm.git
cd archway-crm
./deploy/single-host/up.sh --seed
```

`./deploy/single-host/up.sh --seed` generates random local secrets in `deploy/.env` (mode `0600`), including `ARCHWAY_CRM_SESSION_SECRET`, `CRM_VAULT_MASTER_KEY`, `CRM_PORTAL_SIGNING_SECRET`, and `CRM_REPLY_SIGNING_SECRET`, with `ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL=0`. It runs migrations `0001` through `0031` as `crm_admin` to provision the least-privilege `crm_app` role (`NOSUPERUSER NOBYPASSRLS`), seeds the default `b2b-core` SaaS workspace (companies, people, deals, subscriptions, quotes, and signed buyer portal links) as `crm_app`, and starts `crm-api`, `crm-worker`, `crm-app`, and `crm-portals`. Omit `--seed` (or keep `CRM_SEED_DEMO_RECORDS=0`) to bootstrap an empty workspace with the active 6-stage `sales` pipeline and zero demo records. Pass `--pack b2b-wholesale-commerce` or `--pack agency-partnerships` to `archway-crm seed` for optional vertical starter packs.

To pull published multi-arch GHCR images instead of building locally on a tagged release, set `CRM_IMAGE_TAG` (for example `CRM_IMAGE_TAG=2.7.0`) and run `docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml pull` before `up -d`.

Open the local endpoints after boot:

- Operator workspace at `http://127.0.0.1:3020/today` (first visit opens `/sign-in` to create the initial local admin account)
- Interactive OpenAPI 3.1 explorer at `http://127.0.0.1:4201/v1/docs`
- Public buyer portals at `http://127.0.0.1:4321/`

Query the seeded companies over the `/v1/mcp` JSON-RPC 2.0 endpoint:

```sh
TOKEN=$(awk -F= '/^ARCHWAY_CRM_TOKEN=/{print $2}' deploy/.env)
curl -fsS http://127.0.0.1:4201/v1/mcp \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"crm_query_records","arguments":{"object":"company","compact":true,"limit":5}}}'
```

To verify the API, pipeline board, local warrants, CSV export, and workspace SSR in one command, run `node --env-file=deploy/.env scripts/smoke-standalone.mjs`. To run the CI-gated 12-journey founder acceptance suite against a live PostgreSQL 18 instance, run `CRM_TEST_DATABASE_URL="postgres://..." pnpm run verify:founder`. To query the same companies from Python, follow the [Python SDK quickstart](packages/sdk-python/README.md#install).

Stop the local stack:

```sh
docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml down
```

To start the optional local Temporal dev server (`http://127.0.0.1:8234/`, override via `TEMPORAL_UI_PORT`), pass `--profile temporal` to Docker Compose.

## Connect Claude Desktop or Cursor over MCP

Build the CLI once with `pnpm --filter @archwayai/crm-cli... build`. Mint a scoped agent key (`acrm_ag.<org>.<hex>`) on `/governance` with an explicit tool list, or use your local `ARCHWAY_CRM_TOKEN` for local testing. Add this entry to `claude_desktop_config.json` or `.cursor/mcp.json`, and set `/path/to/archway-crm` to the absolute path of your checkout:

```json
{
	"mcpServers": {
		"archway-crm": {
			"command": "node",
			"args": [
				"/path/to/archway-crm/packages/cli/dist/index.js",
				"mcp-stdio",
				"--api-url",
				"http://127.0.0.1:4201",
				"--org",
				"org_demo"
			],
			"env": {
				"ARCHWAY_CRM_AGENT_KEY": "acrm_ag.org_demo.REPLACE_WITH_SCOPED_KEY"
			}
		}
	}
}
```

Clients that speak HTTP JSON-RPC 2.0 can connect directly to `http://127.0.0.1:4201/v1/mcp` with `Authorization: Bearer <token>`. See [docs/MIGRATING.md](docs/MIGRATING.md) for CSV migration instructions from HubSpot, Attio, Folk, Apollo, and Salesforce.

## Architecture and license comparison

This table compares shipped capabilities and licensing models across Archway CRM and common alternatives.

| Dimension | Archway CRM | Twenty | HubSpot | Attio | Apollo and Folk |
| --- | --- | --- | --- | --- | --- |
| License | Apache-2.0 | AGPL-3.0 plus Enterprise license | Proprietary SaaS | Proprietary SaaS | Proprietary SaaS |
| Open-core or `ee/` paywall | No (`scripts/check-invariants.mjs` fails if `ee/` exists) | Yes (enterprise modules require paid license) | Tiered SaaS plans | Tiered SaaS plans | Tiered SaaS plans |
| Self-hosted single database | Yes (PostgreSQL 18 only, zero Redis or Kafka) | Self-hostable (PostgreSQL, Redis, and worker) | No | No | No |
| Zero-DDL custom objects | Yes (constant `pg_catalog` with typed side-index) | Runtime per-workspace schema and table DDL | Proprietary (Enterprise tier) | Proprietary workspace objects | Limited custom fields |
| Multi-inbox sequences and unsubscribe | Yes (durable dispatch claims, Gmail, M365, IMAP, SES, Resend, RFC 8058) | Partial (mailbox sync, workflow-based sequences) | Paid Sales Hub tiers | Paid tiers and integrations | Yes (Apollo sequences, Folk mail merge) |
| Buyer Deal Rooms and CPQ PDFs | Yes (Astro portals, HMAC tokens, BigInt FX PDFs) | No built-in buyer rooms or CPQ | Paid Commerce and Sales tiers | No built-in CPQ or deal rooms | No built-in CPQ or deal rooms |
| MV3 Chrome Clipper | Yes (Apache-2.0 `apps/extension` for LinkedIn, Gmail, web) | Community and third-party extensions | Proprietary Chrome extension | Proprietary Chrome extension | Proprietary Chrome extensions |
| Default-deny MCP and approval warrants | Yes (94 tools, exact allowlists, single-use warrants, `/governance?warrant=` inbox) | MCP server without single-use approval warrants | Official MCP connector (OAuth scopes) | API and MCP integrations (OAuth scopes) | API and MCP integrations |
| Database-enforced `FORCE RLS` | Yes (94 tables, `crm_app` with `NOBYPASSRLS`) | Workspace schemas routed in application layer | Managed SaaS | Managed SaaS | Managed SaaS |

## Architecture

```mermaid
flowchart LR
  APP["Operator App (Next.js 16, :3020)"] --> API["Control Plane API (Hono, :4201)"]
  PORTALS["Buyer Portals (Astro 5, :4321)"] --> API
  AGENTS["AI Agents, CLI and SDKs (/v1/mcp)"] --> API
  API --> KERNEL["crm-kernel (Rust / WASM)"]
  API --> PG[("PostgreSQL 18 (94 FORCE RLS tables)")]
  API --> LEDGER["Approval Gate (Local PG or Action Ledger warrants)"]
  WORKER["Background Worker (PostgreSQL polling)"] --> PG
  WORKER --> MAIL["Mail and Sync (Gmail, M365, IMAP, Resend, SES)"]
  PG -.-> EXPORT["NDJSON Snapshots (DuckDB / Parquet export)"]
```

## Solo-founder GTM scope and prerequisites

This table lists what Archway CRM ships today, which integrations require your own API keys, and which adjacent products stay out of scope (DAG workflows, B2C CDP, bulk email marketing, and ticket SLA helpdesks).

| Workflow | What ships in Archway CRM today | Scope notes and prerequisites |
| --- | --- | --- |
| CRM migration and re-import | Non-destructive CSV migrations (`POST /v1/import/migrate` and `archway-crm import`) for HubSpot, Salesforce, Attio, Folk, and Apollo with `dry_run` preview, Attio and Apollo UI import presets, server-side filtered streaming CSV export (`POST /v1/objects/:slug/export.csv` with formula-injection neutralization), locale-aware currency parsing, external-ID matching that preserves untouched fields on partial re-import, and operational opt-out suppression (`consent_state = 'withdrawn'`). | Validate exports with `dry_run: true` first to reconcile deal totals by currency, suppressed contacts, and ambiguous match conflicts before writing. |
| Prospecting and enrichment | Two-step BYO Apollo prospecting (`POST /v1/enrichment/apollo/search` stores redacted prospects by `apollo_id`; `POST /v1/enrichment/apollo/enrich` requires explicit `confirm_credit_spend: true` before calling `/people/match` or `/people/bulk_match`), plus waterfall enrichment across Apollo, People Data Labs, Clearbit and Breeze, live domain fetch, and custom webhooks. | Bring your own Apollo API key (`$secretRef`, such as `env:CRM_ENRICH_APOLLO_KEY`). No proprietary contact database is bundled, and Apollo phone reveal webhooks are not yet wired. |
| Connectors and data sync | Native Slack connector (Block Kit deal alerts, meeting briefs, and interactive approvals), native Stripe webhook verification, outbound MCP connectors, and DuckDB-compatible NDJSON snapshot exports. | Segment, Intercom, and Snowflake ship as connector catalog recipes backed by signed webhooks and NDJSON exports rather than vendor sync daemons. |
| Browser clipping | Zero-dependency Manifest V3 Chromium Browser Clipper (`apps/extension`) with DOM extraction for LinkedIn profiles, LinkedIn company pages, Gmail threads, and web pages. | Clips over `/v1/mcp` (`crm_clip_upsert`) or `/v1/clipper/upsert` with duplicate lookup and a Record 360 sidebar. |
| Quotes, CPQ, buyer rooms, and scheduling | Multi-pipeline CPQ quotes with BigInt FX, multi-page Unicode `%PDF-1.4` rendering, signed Buyer Deal Rooms (`/q/`, `/apply/`, `/book/`, `/estimate/`), separated delivery tracking (`delivery_status`, `delivery_attempts_json`), idempotent quote acceptance, and PostgreSQL GiST exclusion constraints preventing overlapping confirmed bookings. | Buyer rooms run on `apps/portals` (`@astrojs/node`) and verify HMAC-signed tokens minted with `CRM_PORTAL_SIGNING_SECRET`. Sandbox mail sends stay marked `simulated` rather than `sent`. |
| Email deliverability and sync | AWS SES SigV4 and Resend transactional mail with bounce suppression and RFC 8058 one-click unsubscribe, durable cadence dispatch claims (`crm_cadence_dispatch_claims`), Gmail paginated history sync with retry recovery and degraded-health gating, plus Microsoft 365, IMAP/SMTP, and Cloudflare BCC MIME decoding. | Bulk marketing campaigns stay out of scope. New single-host installs start with `CRM_DISABLE_AUTOMATED_OUTBOUND=1`. |
| Auth, SSO, and AI approvals | Standalone email and password sign-in with first-run admin setup at `/sign-in`, scrypt password hashes (`crm_local_users`), AES-256-GCM encrypted `HttpOnly` sessions (`ARCHWAY_CRM_SESSION_SECRET`), and SCIM deactivation enforcement. Standalone mode runs `PostgresLocalActionLedger` (`crm_local_warrants`) with a `/governance?warrant=<actionId>` approval inbox for `closed_won` moves, quote sends, and destructive pipeline edits, or pairs with Archway Console OAuth 2.1 PKCE and Archway Action Ledger (`ARCHWAY_ACTION_LEDGER_URL`). | Keep `ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL=0` in production. Interactive browser SAML and OIDC SSO runs via Archway Console or an external reverse proxy. |

## Live preview

- Operator workspace at `https://crm.archwayai.com`
- Control plane API, A2A Agent Card (`/v1/agent-card.json`), `llms.txt` (`/v1/llms.txt`), `llms-full.txt` (`/v1/llms-full.txt`), interactive OpenAPI explorer (`/v1/docs`), OpenAPI 3.1 JSON (`/v1/openapi.json`, 228 paths and 284 operations at 14,322 gzipped bytes), SSE stream, and 94-tool MCP server at `https://api.crm.archwayai.com`
- Public buyer portals at `https://portals.crm.archwayai.com` (`/q/[token]`, `/apply/[token]`, `/book/[token]`, `/estimate/[token]`)

## Local development

Run the services directly with Node 24, pnpm 10 or newer, Rust, and local PostgreSQL 18 (`127.0.0.1:5441`):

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

Run the verification suite, live PostgreSQL 18 founder-journey acceptance suite, and Python SDK tests:

```sh
pnpm run verify
pnpm run test
CRM_TEST_DATABASE_URL="$POSTGRES_ADMIN_URL" pnpm run verify:founder
PYTHONPATH=packages/sdk-python python3 -m unittest discover -s packages/sdk-python/tests -v
```

## Capabilities

- **Default-deny 94-tool MCP server, standalone warrant inbox, and SDKs.** `/v1/mcp` exposes 94 tools (9 warrant-gated), 6 `crm://*` resources, and 4 workflow prompts. Mint scoped agent keys (`acrm_ag.<org>.<hex>`) with exact-name tool allowlists, review pending agent actions in `/governance?warrant=<actionId>`, claim per-record leases (`crm_claim_record`), log cross-bot handoffs (`crm_log_handoff`), enforce hourly mutation budgets, and integrate with `@archwayai/crm-sdk` or `packages/sdk-python`.
- **Middle-out GTM capture router, GitOps config, and commercial safety.** Capture inbound leads from [acquisition feeds](docs/GTM-CAPTURE.md) via `POST /v1/gtm/capture` with immutable origin-bucket locking, deterministic `Idempotency-Key` and `submission_id` deduplication, consumer-domain protection (`gmail.com`, `hey.com`, `pm.me`), `LOW`, `MID`, and `HIGH` motion-lane routing, 4-field closed-deal return strokes, and version-controlled GTM config (`export`, `diff`, `apply`). Commercial eligibility checks pause outbound sequences for existing customers (distinguishing active `arr_cents` from prospect `Annual Revenue`) and accounts with unresolved critical support escalations, paired with `CRM_DISABLE_AUTOMATED_OUTBOUND=1` and `CRM_SHADOW_MODE=1`.
- **Multi-pipeline customization, Stage-Gate Builder, and governed agent authoring.** Create multiple pipelines with starter templates (New Business, Renewals and Expansion, Partner Channel, and Wholesale and Enterprise), edit stages with probabilities, rotting SLAs, and Stage-Gate Blueprints from `/pipeline`, `/catalog`, `/ask`, CLI, SDKs, or MCP, transfer deals across pipelines atomically, and protect destructive edits behind workspace policies and approval warrants.
- **Full-screen streaming Ask and Act (`/ask`) and governed AI backfill.** Run persisted multi-turn Ask threads with SSE token streaming, live CRM tool calls, inline sortable tables, inline SVG charts, chat-proposed schema updates, and warrant-gated batch AI field backfills under human RBAC enforcement.
- **Dense semantic embeddings and Hybrid RRF search.** Store normalized `real[]` embeddings in `crm_semantic_embeddings` with pure PostgreSQL 18 SQL `crm_cosine_similarity` (zero extension dependency), with support for OpenAI, OpenRouter, and Gemini `/v1/embeddings` plus a deterministic 256-dimension fallback.
- **Revival radar, buying-committee threading gaps, and knowledge dreaming.** Detect closed-lost deals entering their revival window, flag single-threaded high-value deals missing buying-committee roles, queue warm drafts directly into `/today`, synthesize recurring GTM learnings into `knowledge/workspace/gtm-learnings.md` with diff preview and human approval, generate zero-PII quarterly Evidence Drops, and run 3-step buyer journey simulations.
- **Knowledge and skills virtual filesystem and per-user memory.** Manage sales skills and workspace docs standalone at `/v1/filesystem/*` with private cross-chat memory (`crm_user_agent_memories`), or pair with an external `archway.kb.v1` knowledge server.
- **Native Slack connector and interactive approvals.** Deliver Block Kit meeting briefs, deal alerts, and interactive Approve and Reject cards verified with per-org derived HMAC-SHA256 signing secrets, `hooks.slack.com` host pinning, `team_id` binding, and replay deduplication.
- **Two-step prospecting, enrichment waterfall, and relationship intelligence.** Search Apollo without spending credits, confirm credit spend explicitly before unlocking emails, chain Apollo, People Data Labs, Clearbit and Breeze, and custom webhook enrichers with SSRF guards, and compute 0 to 100 recency-decayed relationship strength scores, median reply hours, 30-day trends, and warm-intro team paths excluding `private` activities.
- **Spreadsheet-grade Directory, filtered CSV export, custom-object pagination, and collaborative Inbox 2.0.** Resize columns, pin primary columns, navigate grids with Arrow and Enter keys, import via Attio and Apollo UI presets, export complete filtered record sets server-side (`POST /v1/objects/:slug/export.csv` with formula-injection neutralization), paginate standard and custom objects across ties and NULL values with canonical `NULLS LAST` keyset cursors, persist REST `Idempotency-Key` receipts across restarts in PostgreSQL (`crm_rest_idempotency_keys`), customize per-object Record 360 layouts, manage shared inbox triage with private `@mention` notes and AI Copilot reply drafts, and run opt-in open and click tracking with Sequence A/B variants and multi-inbox rotation.
- **Interactive SVG analytics, forecasting, CPQ, and Buyer Deal Rooms.** Build multi-tab dashboards with `line`, `area`, `stacked_bar`, `bar`, `funnel`, and `pivot` SVG charts, time buckets, RBAC-scoped cross-object Company joins, `win_rate`, quarterly forecasts, multi-touch attribution, CPQ quotes with BigInt FX and multi-page Unicode `%PDF-1.4` exports, DuckDB-compatible NDJSON snapshot exports, and live Buyer Quote Rooms and Pricing Estimators (`apps/portals`).
- **Chromium Browser Clipper extension (`apps/extension/`).** Clip Gmail threads, LinkedIn profiles, and company pages into Archway CRM over `/v1/mcp` (`crm_clip_upsert`) from a zero-dependency Apache-2.0 Manifest V3 popup and sidepanel.
- **Enterprise standalone administration.** Configure hierarchical sales teams, round-robin territory auto-assignment rules, custom RBAC policies, three-channel governance matrices, reversible soft-delete restore, SAML and OIDC SSO provider records, RFC 7643 and 7644 SCIM 2.0 provisioning (`crm_scim_*`), and a 6-app connector catalog (Stripe, Linear, Slack, Segment, Intercom, Snowflake).

## Documentation

- [docs/MIGRATING.md](docs/MIGRATING.md) walks through migrating from HubSpot, Attio, Folk, Apollo, and Salesforce, configuring BYO Apollo keys, loading the Chrome Clipper, and connecting MCP clients.
- [docs/BENCHMARKS.md](docs/BENCHMARKS.md) reports reproducible loopback HTTP and PostgreSQL 18.7 `FORCE RLS` query latencies at 500-company and 5,000-company scales, `client_query_batches` counts, and Rust/WASM `crm-kernel` micro-benchmarks.
- [docs/LAUNCH-KIT.md](docs/LAUNCH-KIT.md) holds the Show HN post drafts, Product Hunt listing copy, 3-minute flagship demo script, gallery captions, and release checklist.
- [docs/database.md](docs/database.md) explains PostgreSQL 18 `FORCE ROW LEVEL SECURITY` across 94 tenant tables, migrations `0001` through `0031`, and least-privilege role separation.
- [deploy/DEPLOY.md](deploy/DEPLOY.md) explains single-host Docker Compose self-hosting and cloud deployment on Vercel, Neon, and DigitalOcean.
- [docs/GTM-CAPTURE.md](docs/GTM-CAPTURE.md) and [docs/LEAD-EVENTS.md](docs/LEAD-EVENTS.md) cover inbound lead capture, routing, GTM scores, and web form subscriptions.
- [docs/RFC-PHASE-0.md](docs/RFC-PHASE-0.md) covers architecture, spike results, custom objects, and email lanes.
- [DESIGN.md](DESIGN.md) defines design tokens and component rules.
- [docs/OSS-RELEASE-CHECKLIST.md](docs/OSS-RELEASE-CHECKLIST.md) tracks open-source release verification gates and measured acceptance status.
- [CHANGELOG.md](CHANGELOG.md), [SECURITY.md](SECURITY.md), [CONTRIBUTING.md](CONTRIBUTING.md), and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) cover release history, security boundaries, contributor rules, and community standards.

## Workspace packages

- `crates/crm-kernel` compiles record-view Filter ASTs to parameterized PostgreSQL SQL with canonical `NULLS LAST` keyset cursors, evaluates Stage-Gate Blueprints and formulas, scores dedupe and relationship warmth, computes RFC 8785 digests, and scans for raw secrets.
- `packages/kernel-wasm` loads the WebAssembly build of `crm-kernel` in Node and browsers.
- `packages/contracts` holds Zod request schemas, natural-language filter parsing, CSV and incumbent CRM importers, signed portal tokens, multi-page Unicode quote PDF rendering, and OIDC JWT verification.
- `packages/db` and `sql/` contain migrations `0001` through `0031` (94 `FORCE RLS` tables), least-privilege role setup, durable REST idempotency receipts (`crm_rest_idempotency_keys`), standalone auth and local warrant tables, booking GiST exclusion constraints, quote delivery tracking, multi-pipeline administration, commercial eligibility lookups, hybrid RRF and semantic search, zero-write simulation, multi-agent leases, webhooks, RBAC, forecasting, CPQ, calendars, documents, and enterprise admin repositories.
- `packages/config` plans and applies `archway.crm.config.v1` starter packs with `$secretRef` validation.
- `packages/mail` implements 4 rep email adapters (Gmail with paginated history recovery, Microsoft 365, IMAP/SMTP, Cloudflare BCC with MIME decoding), 2 transactional transports (Resend, Amazon SES SigV4), and shared quote proposal email rendering.
- `packages/semantic-layer` exports the `crm_revenue` metrics group, integer-cents Pipeline Waterfall analytics, and DuckDB-compatible rollup SQL.
- `packages/flow-extension` ships the workflow extension manifest and 3 starter automation templates.
- `packages/mcp` runs the 94-tool JSON-RPC 2.0 MCP server, `PostgresLocalActionLedger`, and Action Ledger v2 client.
- `packages/sdk` exports `@archwayai/crm-sdk` (typed TypeScript client with automatic `Idempotency-Key` retries, agent budget tracking, and HMAC-SHA256 webhook signature verification).
- [`packages/sdk-python`](packages/sdk-python/README.md) exports the zero-dependency Python 3.10+ `archway-crm` SDK for core, v2.4, v2.5 multi-pipeline, and GTM Command Center routes.
- `packages/cli` provides `archway-crm` commands (`migrate`, `seed`, `import`, `validate`, `plan`, `apply`, `export`, `query`, `ask`, `fs`, `pipelines`, `gtm`, `eval`, `mcp-stdio`). All API commands default to `http://127.0.0.1:4201`.
- `packages/workers` runs the durable worker loop, execution-time commercial eligibility and outbound interlock checks, Temporal workflow specs, Ask v2.4, field backfills, dense embeddings, Slack connector, enrichment waterfalls, relationship intelligence, email tracking, enterprise admin, playbooks, reply-intent classification, transcript extraction, meeting prep, and AI shadow evaluations.
- `workers/bcc-router` forwards signed BCC mail with decoded MIME content from Cloudflare Email Routing to `/v1/mail/inbound/bcc`.
- `agent-pack/` bundles the verified `AGENTS.md`, `permissions.json`, `mcp.json`, `config.json`, and `archway.manifest.json`.
- `apps/api` serves the Hono control plane API on port `4201`.
- `apps/app` serves the Next.js 16 operator app (`/ask`, `/today`, `/pipeline`, `/inbox`, `/directory/[slug]`, `/records/[slug]/[id]`, `/reports`, `/catalog`, `/governance`) on port `3020`.
- `apps/portals` serves the Astro 5 buyer portals (`/q/[token]`, `/apply/[token]`, `/book/[token]`, `/estimate/[token]`) on port `4321`.
- `apps/extension` builds the zero-dependency Apache-2.0 Manifest V3 Chromium Browser Clipper extension.
