# Archway CRM

[![CI](https://github.com/Archway-AI/archway-crm/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Archway-AI/archway-crm/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Live Demo](https://img.shields.io/badge/Live_Demo-crm.archwayai.com-0d9488.svg)](https://crm.archwayai.com)
[![PostgreSQL 18](https://img.shields.io/badge/PostgreSQL-18_FORCE_RLS-336791.svg)](docs/database.md)
[![Rust / WASM](https://img.shields.io/badge/Kernel-Rust_%2F_WASM-dea584.svg)](crates/crm-kernel)

Archway CRM is an open-source, self-hosted Postgres CRM for technical founders and their AI agents. Own your customer data in PostgreSQL, manage prospects, deals, and quotes, and give agents scoped access to your sales pipeline with human approval before consequential actions run.

- **Own your data.** Single PostgreSQL 18 database with tenant-scoped `FORCE ROW LEVEL SECURITY`, bounded CSV import and export with exact integer minor units, reconciliation, and documented field limitations ([docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)), keyset-paginated NDJSON snapshots, Apache-2.0 license, zero `ee/` paywalls, and no Redis, Kafka, or Temporal requirement.
- **Run your sales process.** Contacts, companies, deals, zero-DDL custom objects, multi-pipeline stages, tasks, provider-threaded email conversations, quotes with downloadable PDF order forms, and interactive Astro 5 Buyer Deal Rooms.
- **Control your agents.** Default-deny 94-tool MCP `2025-06-18` server (`@archwayai/crm-mcp`) with exact-name tool allowlists, 9 warrant-annotated high-risk tools paused behind single-use approval warrants (`war_v1` or standalone local `war_local_v1`), cross-process PostgreSQL hourly mutation budgets, a `/governance?warrant=<actionId>` approval inbox, unified `DeliveryStatus` (`simulated` vs `provider_accepted`) parity, and append-only audit history.
- **Bring your providers.** Connect your own Gmail, Microsoft 365, IMAP/SMTP, Resend, AWS SES, BYO Apollo prospect discovery and enrichment, Slack, and AI models behind `$secretRef` pointers (`env:` or `connect:`) or AES-256-GCM sealed OAuth vault bindings without bundling a proprietary contact database.

Record-view filters compile through a Rust and WebAssembly kernel (`crates/crm-kernel`) to parameterized SQL with canonical `NULLS LAST` keyset cursors. Application repositories execute parameterized SQL directly under the least-privilege `crm_app` role (`NOSUPERUSER NOBYPASSRLS`).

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

Install Docker and OpenSSL, then clone the repository and start an **empty workspace** (active 6-stage `sales` pipeline, zero demo records, `CRM_DISABLE_AUTOMATED_OUTBOUND=1`, and fail-closed standalone auth):

```sh
git clone https://github.com/Archway-AI/archway-crm.git
cd archway-crm
./deploy/single-host/up.sh
```

To try a **seeded demo workspace** (`b2b-core` SaaS sample records including `Acme Cloud Systems`, people, deals, subscriptions, quotes, and signed buyer portal links), pass `--seed`:

```sh
./deploy/single-host/up.sh --seed
```

`./deploy/single-host/up.sh` generates random local secrets in `deploy/.env` (mode `0600`), including `ARCHWAY_CRM_SESSION_SECRET`, `CRM_VAULT_MASTER_KEY`, `CRM_PORTAL_SIGNING_SECRET`, and `CRM_REPLY_SIGNING_SECRET`, with `ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL=0`. It runs migrations `0001` through `0035` as `crm_admin` to provision the least-privilege `crm_app` role (`NOSUPERUSER NOBYPASSRLS`) and starts `crm-api`, `crm-worker`, `crm-app`, and `crm-portals`. Pass `--pack b2b-wholesale-commerce` or `--pack agency-partnerships` to `archway-crm seed` for optional vertical starter packs.

Initial installation gives you a local loopback stack with sandbox mail. Before exposing Archway CRM to real traffic or migrating customer data, configure your hosted HTTPS origins and providers:

- Follow [deploy/DEPLOY.md](deploy/DEPLOY.md) for canonical hosted URLs (`CRM_PUBLIC_BASE_URL`, `CRM_APP_URL`, `CRM_PORTALS_URL` with startup non-loopback preflight), backups (`deploy/single-host/backup.sh`), logical restore verification (`deploy/single-host/verify-restore.sql`, `scripts/test-restore-check.sh`), and disaster recovery.
- Follow [docs/MAILBOX-OAUTH-SETUP.md](docs/MAILBOX-OAUTH-SETUP.md) for Google Cloud Console (Gmail and Google Calendar) and Microsoft Entra ID (Microsoft 365 Graph Mail and Calendar) OAuth setup, scopes, redirect URIs, and sync health checks.
- Follow [docs/SLACK-SETUP.md](docs/SLACK-SETUP.md) for standalone Slack notifications and interactive approvals.
- Review [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) and [docs/KNOWN-LIMITATIONS.md](docs/KNOWN-LIMITATIONS.md) for incumbent migration compatibility, current operational bounds, the forward-only schema upgrade policy, and running Archway CRM independently on PostgreSQL 18 alone.

To pull published multi-arch GHCR images instead of building locally on a tagged release, set `CRM_IMAGE_TAG` (for example `CRM_IMAGE_TAG=2.7.0`) and run `docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml pull` before `up -d`.

Open the local endpoints after boot:

- Operator workspace at `http://127.0.0.1:3020/today` (first visit opens `/sign-in` to create the initial local admin account)
- Interactive OpenAPI 3.1 explorer at `http://127.0.0.1:4201/v1/docs`
- Public buyer portals at `http://127.0.0.1:4321/`

Query records over the `/v1/mcp` JSON-RPC 2.0 endpoint:

```sh
TOKEN=$(awk -F= '/^ARCHWAY_CRM_TOKEN=/{print $2}' deploy/.env)
curl -fsS http://127.0.0.1:4201/v1/mcp \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"crm_query_records","arguments":{"object":"company","compact":true,"limit":5}}}'
```

Stop the local stack:

```sh
docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml down
```

To start the optional local Temporal dev server (`http://127.0.0.1:8234/`, override via `TEMPORAL_UI_PORT`), pass `--profile temporal` to Docker Compose.

## Verification scope

Archway CRM separates live local database and browser verification from live third-party provider account checks:

- **Single-host smoke check (requires `--seed`).** Run `node --env-file=deploy/.env scripts/smoke-standalone.mjs` against a stack started with `./deploy/single-host/up.sh --seed`. The smoke script expects the seeded `b2b-core` workspace (`Acme Cloud Systems`) and verifies fail-closed auth, the API, pipeline board, local warrants, CSV export, and workspace SSR.
- **Live PostgreSQL 18 and loopback HTTP acceptance suite (`pnpm run verify:founder`).** Run `CRM_TEST_DATABASE_URL="postgres://..." pnpm run verify:founder` to execute all 38 founder acceptance journeys against real PostgreSQL 18 (`102` `FORCE RLS` tables across `35` migrations, `NOSUPERUSER NOBYPASSRLS`) and real loopback HTTP (`@hono/node-server` + `fetch()`) with deterministic local adapters. Journey 26 runs a real `pg_dump` to a fresh database `psql` restore, verifies `deploy/single-host/verify-restore.sql` (`CRM_RESTORE_READY`), and reconciles business row, dispatch claim, buyer-outbox, and agent mutation budget counts.
- **Production-backed browser E2E (`CRM_REQUIRE_BROWSER=1 pnpm run verify:ui:prod`).** Runs headless Chromium (via `gstack/browse`; see [docs/KNOWN-LIMITATIONS.md](docs/KNOWN-LIMITATIONS.md)) against live `crm-api` and PostgreSQL 18 with zero preview fallback, covering both the Next.js operator app and Astro buyer portals. Always pass `CRM_REQUIRE_BROWSER=1` so a missing browser fails instead of skipping.
- **Full release verification gate (`pnpm run verify:release`) and candidate image gate (`.github/workflows/release-images.yml`).** Requires pre-built artifacts (run `pnpm run build` first) and runs all 7 fail-closed gates in one command: workspace invariants (`check`, `check:test`), AST ratchets (`test:db-loop-ratchet`, `test:source-grep-ratchet`, `test:canonical-helpers-ratchet`), the 38-journey PostgreSQL 18 suite (`verify:founder`), and mandatory Next.js + Astro Chromium E2E (`CRM_REQUIRE_BROWSER=1 verify:ui:prod`). Tagged GHCR multi-arch container builds pass through the `verify-candidate` gate (invariants, all 3 AST ratchets, and 38-journey `verify:founder`) in `.github/workflows/release-images.yml`.
- **Live third-party account checks.** Real external Gmail, Microsoft 365, Apollo, Slack, and transactional mail (Resend or AWS SES) account checks require operator credentials and remain explicit pre-release gates in [docs/OSS-RELEASE-CHECKLIST.md](docs/OSS-RELEASE-CHECKLIST.md).

To query records from Python, follow the [Python SDK quickstart](packages/sdk-python/README.md#install). See [docs/database.md](docs/database.md#database-bootstrap-timing) and [docs/BENCHMARKS.md](docs/BENCHMARKS.md) for measured loopback HTTP, PostgreSQL 18, and Rust/WASM latency.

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

Clients that speak MCP `2025-06-18` Streamable HTTP JSON-RPC 2.0 can connect directly to `http://127.0.0.1:4201/v1/mcp` with `Authorization: Bearer <token>`. Both transports handle `initialize`, `notifications/initialized` (HTTP `202`, silent on `mcp-stdio`), and `ping`. See [docs/MIGRATING.md](docs/MIGRATING.md) for CSV migration instructions from HubSpot, Attio, Folk, Apollo, and Salesforce.

## Competitor and architecture scope comparison

Use Archway as your self-hosted CRM and governed sales workspace. Bring Apollo or another enrichment provider when you need prospect data. For the full feature-by-feature migration and workflow matrix with test evidence and explicit unsupported rows, see [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

| Dimension | Archway CRM | Attio | Folk | HubSpot Sales Hub | Apollo (BYO prospect discovery and enrichment) | Twenty |
| --- | --- | --- | --- | --- | --- | --- |
| License and paywalls | Apache-2.0, zero `ee/` directories (enforced in CI) | Proprietary SaaS | Proprietary SaaS | Proprietary SaaS | Proprietary SaaS | AGPL-3.0 plus Enterprise license |
| Hosting and database | Self-hosted single PostgreSQL 18 (102 `FORCE RLS` tables across 35 migrations, zero Redis or Kafka) | Managed SaaS | Managed SaaS | Managed SaaS | Managed SaaS | Self-hostable (PostgreSQL, Redis, worker) |
| Custom objects and data model | Zero-DDL JSONB + typed side-index (`O(1)` `pg_catalog`); multi-value Attio emails and domains index the primary value and preserve secondaries in `custom_fields.secondary_emails` and `custom_fields.secondary_domains` with warnings | Flexible objects, list attributes, native multi-value fields | Lightweight contacts, groups, workflow fields | Enterprise-tier custom objects | Fixed sales engagement schema | Runtime per-workspace DDL tables |
| Sales pipeline, CPQ, and buyer rooms | Multi-pipeline boards, exact integer-cents FX quotes, downloadable PDFs, Astro 5 Buyer Deal Rooms, duration-aware bookings + `btree_gist` | Pipeline views; no built-in CPQ or buyer rooms | Pipeline and relationship tracking; no built-in CPQ | Full Sales Hub and Commerce ecosystem | Sequences and deal tracking; no CPQ or buyer rooms | Pipeline boards; no built-in CPQ or buyer rooms |
| Prospecting and enrichment | BYO Apollo prospect discovery and enrichment (`ApolloProspectModal` + REST API) and waterfall enrichers; no bundled contact database or phone dialer | Enrichment built into SaaS plans | Built-in enrichment and browser clipper | Breeze enrichment on paid plans | Native proprietary contact database, phone data, and multichannel dialer | API and third-party integrations |
| Agent governance and MCP | 94 MCP `2025-06-18` tools (`@archwayai/crm-mcp`), exact allowlists, 9 warrant-annotated high-risk tools, PostgreSQL hourly mutation budgets, `/governance?warrant=` inbox, PostgreSQL data ownership + human-approved governed agent execution | API and MCP (OAuth scopes) | API and integrations | Official MCP connector (OAuth scopes) | Proprietary database, API, and Apollo's own MCP integration | MCP server without single-use approval warrants |
| Out-of-scope ecosystems | No bulk email marketing, DAG workflow engine, B2C CDP, or ticket SLA desk (separate Archway products) | Focused on CRM and workflows | Focused on relationship CRM and outreach | Broad Marketing, Service, Ops, and CMS suite | Prospecting database plus multichannel sales engagement | Core CRM |

## Architecture

```mermaid
flowchart LR
  APP["Operator App (Next.js 16, :3020)"] --> API["Control Plane API (Hono, :4201)"]
  PORTALS["Buyer Portals (Astro 5, :4321)"] --> API
  AGENTS["AI Agents, CLI and SDKs (/v1/mcp)"] --> API
  API --> KERNEL["crm-kernel (Rust / WASM)"]
  API --> PG[("PostgreSQL 18 (102 FORCE RLS tables)")]
  API --> LEDGER["Approval Gate (Local PG or Action Ledger warrants)"]
  WORKER["Background Worker (PostgreSQL polling)"] --> PG
  WORKER --> MAIL["Mail and Sync (Gmail, M365, IMAP, Resend, SES)"]
  PG -.-> EXPORT["NDJSON Snapshots (DuckDB / Parquet export)"]
```

## Solo-founder GTM scope and prerequisites

This table details what ships in Archway CRM today, exact operational limits, and what requires your own credentials or stays out of scope.

| Workflow | What ships in Archway CRM today | Scope notes and prerequisites |
| --- | --- | --- |
| CSV migration, CSV export, and NDJSON snapshots | Bounded CSV import and export with exact integer minor units, reconciliation, and documented field limitations ([docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)). Unified normalization across 6 sources (`generic`, `hubspot`, `salesforce`, `folk`, `attio`, `apollo` with 18 bundled sample CSVs verified), authoritative external IDs (`external_refs.<source>_id`) with explicit `identity_conflict` reporting, server-backed `dry_run: true` preview before apply, strict RFC-4180 `malformed_csv_row` and `invalid_currency` quarantine, unified opt-out and hard-bounce suppression across generic, incumbent, and Incoming Leads (`POST /v1/gtm/capture`) paths, list slug collision disambiguation across object types, unkeyed duplicate deal preservation, secondary associations in `crm_record_links`, and partial re-imports that preserve omitted fields. Bounded filtered CSV export (`POST /v1/objects/:slug/export.csv`, up to 50,000 rows or 25 MiB per request) emits exact integer minor units on `*_cents` headers, applies RBAC row scoping, field masking, and formula neutralization, and sets exact completeness headers (`X-Export-Row-Count`, `X-Export-Truncated`, `X-Export-Limit-Rows`, `X-Export-Limit-Bytes`). NDJSON snapshot export (`GET /v1/analytics/snapshots/export.ndjson`) supports keyset cursor pagination (up to 50,000 rows per page). | Multi-value Attio emails and domains index the primary value and preserve secondaries in `custom_fields.secondary_emails` and `custom_fields.secondary_domains` with warnings. Incumbent migrations cap combined CSV input at 4 MiB inside a 5 MiB HTTP body. Historical notes, meetings, list-entry custom attributes, active sequences, and automated batch reversal are not yet supported; see [docs/KNOWN-LIMITATIONS.md](docs/KNOWN-LIMITATIONS.md). |
| Prospecting and enrichment | BYO Apollo prospect discovery and enrichment via `ApolloProspectModal` (**Find prospects (Apollo)** on `/directory/person` and `/directory/company`) and REST API (`POST /v1/enrichment/apollo/search` for zero-credit discovery and redacted persistence; `POST /v1/enrichment/apollo/enrich` requiring explicit credit confirmation before `/people/match` or `/people/bulk_match`), separate from general waterfall enrichment across Apollo, People Data Labs, Clearbit and Breeze, live domain fetch, and custom webhooks. | BYO enrichment credentials only (`env:CRM_ENRICH_APOLLO_KEY`). Apollo offers its own MCP integration and proprietary database; Archway's differentiator is PostgreSQL data ownership plus human-approved governed agent execution. Credit estimates assume 1 credit per contact, and phone reveal callbacks are unsupported (`422 APOLLO_PHONE_REVEAL_UNSUPPORTED`). |
| Mail sync, sequences, calendar safety, and delivery parity | Provider-threaded email conversations (Gmail, Microsoft 365, IMAP/SMTP) with durable inbound/outbound direction, RFC `Message-ID` replies, and cursor pagination (`crm_mailbox_sync_events`). Recent-message initial Gmail bootstrap (50 messages) followed by incremental history synchronization and multi-tick bounded reconciliation (`nextPageToken`, holding outreach until recovery completes). Microsoft 365 delta sync handles `@removed` tombstones, `@odata.nextLink` continuation deferral, and missing-checkpoint detection (`m365_missing_delta_checkpoint`), using Graph Draft-then-Send (`POST /me/messages` then `POST /me/messages/:id/send`) for standard outbound sends so Exchange Online assigns authoritative `internetMessageId` and `conversationId` and MIME `POST /me/sendMail` with a deterministic RFC `Message-ID` (`buildDeterministicM365RfcMessageId`) for threaded replies (`inReplyTo`, `references`, or custom non-`X-` headers). Fail-closed `503 MAILBOX_CREDENTIALS_UNAVAILABLE` on disconnected mailboxes, fail-closed worker sweeps with a 15-minute default sync freshness window (`CRM_MAILBOX_MAX_SYNC_AGE_MS`, production ignores `0`), durable outbound mail intents (`crm_outbound_mail_intents`), atomic per-mailbox daily send caps (`crm_mailbox_daily_sends`), durable cadence dispatch claims (`crm_cadence_dispatch_claims`), unified `DeliveryStatus` (`simulated` vs `provider_accepted`) across quote issuance, `compose-email`, inbox replies, and approved agent replies, provider-specific calendar retry and reconciliation (`archwayBookingId` lookup for Google Calendar, deterministic `transactionId` for Microsoft Graph) with booking confirmation emails gated on external calendar creation plus HTTP 200 per-calendar error detection and `503 CALENDAR_AVAILABILITY_UNAVAILABLE` guards, AWS SES SigV4 and Resend transactional mail with RFC 8058 unsubscribe, and **Delivery & Operations Health** on `/governance` (`GET /v1/ops/delivery-health` with 1-click **Confirm sent**, **Release & retry**, **Advance step (no resend)**, and **Retry now** recovery). | New installs start with `CRM_DISABLE_AUTOMATED_OUTBOUND=1`. Follow [docs/MAILBOX-OAUTH-SETUP.md](docs/MAILBOX-OAUTH-SETUP.md) for Google Cloud Console and Microsoft Entra ID setup. Bulk marketing campaigns stay out of scope. |
| Quotes, buyer rooms, hosted URLs, and scheduling | Multi-pipeline CPQ quotes with BigInt FX, downloadable multi-page Unicode PDF order forms, signed Astro 5 Buyer Deal Rooms (`/q/`, `/apply/`, `/book/`, `/estimate/`), quote expiration and currency checks inside locked acceptance transactions, transactional `crm_buyer_effect_outbox` with `lease_id` fencing and automatic `crm-api` recovery loop (`crm_buyer_effect_due_orgs`), duration-aware booking availability backed by a PostgreSQL `btree_gist` exclusion constraint (`409 BOOKING_SLOT_UNAVAILABLE`) with booking confirmation emails gated on external calendar creation, and canonical `CRM_PUBLIC_BASE_URL`, `CRM_APP_URL`, and `CRM_PORTALS_URL` with startup non-loopback preflight across all 7 customer and provider URL categories. | Sandbox and shadow deliveries stay classified `delivery_status: "simulated"` (`simulated: true`) across API responses, events, and UI rather than `provider_accepted`. |
| Durable REST idempotency, MCP `2025-06-18`, and OpenAPI 3.1 | PostgreSQL-backed `Idempotency-Key` receipts (`crm_rest_idempotency_keys`, 15-minute TTL) with 512 KiB bounded streaming capture, compact receipts (`x-idempotency-body-omitted: true`) for oversized responses, active 20-second lease heartbeats (60-second stale reclaim), non-reclaimable `receipt_uncertain` state returning `409 IDEMPOTENCY_RECEIPT_UNCERTAIN` past stale timeout when a committed write cannot persist its receipt, `5xx` claim release (`401`, `403`, `408`, and `429` also stay uncached), `409 IDEMPOTENCY_KEY_REUSED` on payload mismatch, and `409 IDEMPOTENCY_REQUEST_IN_PROGRESS` on concurrent claims. Cross-process PostgreSQL hourly mutation budgets (`crm_agent_mutation_budgets`) enforce agent write limits across API instances and restarts. All 366 registered `/v1` routes are documented in OpenAPI 3.1 (`309` paths, `372` total operations, `238` component schemas), with runtime response schema validation on core founder endpoints. | Idempotency receipts cover authenticated REST mutation routes that supply an `Idempotency-Key` header. Responses above 512 KiB omit cached response bodies on replay while preventing duplicate execution. |
| Slack and connectors | Standalone Slack App integration for Block Kit deal alerts, meeting briefs, and interactive Approve and Reject cards with fail-closed `X-Slack-Signature` HMAC-SHA256 verification (`503 SLACK_SIGNING_SECRET_NOT_CONFIGURED` when unset in production, `401 SLACK_SECRET_UNRESOLVED` on unresolved org refs), native Stripe webhook verification, outbound MCP connectors, and DuckDB-compatible NDJSON exports. | Follow [docs/SLACK-SETUP.md](docs/SLACK-SETUP.md) to create a Slack App, set `CRM_SLACK_BOT_TOKEN`, `CRM_SLACK_SIGNING_SECRET`, and `CRM_SLACK_WEBHOOK_URL`, and test against a development workspace. Segment, Intercom, and Snowflake ship as webhook and NDJSON catalog recipes rather than vendor sync daemons. |
| Auth, browser clipper, and AI approvals | Standalone email and password login at `/sign-in` (scrypt hashes in `crm_local_users`, AES-256-GCM `HttpOnly` sessions, SCIM deactivation), standalone `PostgresLocalActionLedger` (`crm_local_warrants`, `/governance?warrant=<actionId>`) or external Action Ledger (`ARCHWAY_ACTION_LEDGER_URL`), and an Apache-2.0 Manifest V3 Chromium Clipper (`apps/extension`) saving through `/v1/mcp` (`crm_clip_upsert`). | Keep `ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL=0` in production. Interactive browser SAML and OIDC SSO runs through Archway Console or an external reverse proxy. |

## Live preview

- Operator workspace at `https://crm.archwayai.com`
- Control plane API, A2A Agent Card (`/v1/agent-card.json`), `llms.txt` (`/v1/llms.txt`), `llms-full.txt` (`/v1/llms-full.txt`), interactive OpenAPI explorer (`/v1/docs`), OpenAPI 3.1 JSON (`/v1/openapi.json`, 309 paths, 372 total operations, all 366 registered `/v1` routes, 238 component schemas), SSE stream, and 94-tool MCP `2025-06-18` server at `https://api.crm.archwayai.com`
- Public buyer portals at `https://portals.crm.archwayai.com` (`/q/[token]`, `/apply/[token]`, `/book/[token]`, `/estimate/[token]`)

## Local development

Run the services directly with Node 24, pnpm 10 or newer, and local PostgreSQL 18 (`127.0.0.1:5441`). `pnpm run build` compiles `packages/kernel-wasm/dist/crm_kernel.wasm` automatically via `node ./scripts/build.mjs --if-missing` using local Rust (`cargo` with `wasm32-unknown-unknown`) if installed, or Docker (`rust:1.100.1-slim`) when `cargo` is not on `PATH` (set `CRM_ALLOW_MISSING_WASM=1` only for TypeScript-only checks). Run `pnpm run wasm:build` to force a rebuild of the WebAssembly kernel.

```sh
pnpm install --frozen-lockfile
cp .env.example .env
docker compose up -d postgres
pnpm run build
set -a && source .env && set +a
node packages/cli/dist/index.js migrate --database-url "$POSTGRES_ADMIN_URL" --app-password "$CRM_APP_PASSWORD"
node packages/cli/dist/index.js seed --database-url "$DATABASE_URL" --org "$ARCHWAY_CRM_ORG_ID"
pnpm run dev
```

Start individual services with `pnpm run dev:api`, `pnpm run dev:worker`, `pnpm run dev:app`, or `pnpm run dev:portals`.

Run the verification suite, live PostgreSQL 18 founder acceptance suite (38 journeys), mandatory production-backed browser E2E (Next.js operator app + Astro buyer portals), full release gate, and Python SDK tests:

```sh
pnpm run verify
pnpm run test
CRM_TEST_DATABASE_URL="$POSTGRES_ADMIN_URL" pnpm run verify:founder
CRM_TEST_DATABASE_URL="$POSTGRES_ADMIN_URL" CRM_REQUIRE_BROWSER=1 pnpm run verify:ui:prod
CRM_TEST_DATABASE_URL="$POSTGRES_ADMIN_URL" pnpm run verify:release
PYTHONPATH=packages/sdk-python python3 -m unittest discover -s packages/sdk-python/tests -v
```

## Capabilities

- **Default-deny 94-tool MCP `2025-06-18` server, standalone warrant inbox, PostgreSQL budgets, and SDKs.** `/v1/mcp` exposes 94 tools (including 9 warrant-annotated high-risk tools gated conditionally behind Action Ledger or local PostgreSQL approval warrants), 6 `crm://*` resources, and 4 workflow prompts, with `initialize`, `notifications/initialized`, `ping`, and silent `mcp-stdio` notification handling. Mint scoped agent keys (`acrm_ag.<org>.<hex>`) with exact-name tool allowlists, review pending agent actions in `/governance?warrant=<actionId>`, claim per-record leases (`crm_claim_record`), log cross-bot handoffs (`crm_log_handoff`), enforce cross-process PostgreSQL hourly mutation budgets (`crm_agent_mutation_budgets`), and integrate with `@archwayai/crm-sdk` or `packages/sdk-python`.
- **Middle-out GTM capture router, GitOps config, and commercial safety.** Capture inbound leads from [acquisition feeds](docs/GTM-CAPTURE.md) via `POST /v1/gtm/capture` with immutable origin-bucket locking, deterministic `Idempotency-Key` and `submission_id` deduplication, consumer-domain protection (`gmail.com`, `hey.com`, `pm.me`), `LOW`, `MID`, and `HIGH` motion-lane routing, 4-field closed-deal return strokes, and version-controlled GTM config (`export`, `diff`, `apply`). Commercial eligibility checks pause outbound sequences for existing customers (distinguishing active `arr_cents` from prospect `Annual Revenue`) and accounts with unresolved critical support escalations, paired with `CRM_DISABLE_AUTOMATED_OUTBOUND=1` and `CRM_SHADOW_MODE=1`.
- **Multi-pipeline customization, Stage-Gate Builder, and governed agent authoring.** Create multiple pipelines with starter templates (New Business, Renewals and Expansion, Partner Channel, and Wholesale and Enterprise), edit stages with probabilities, rotting SLAs, and Stage-Gate Blueprints from `/pipeline`, `/catalog`, `/ask`, CLI, SDKs, or MCP, transfer deals across pipelines atomically, and protect destructive edits behind workspace policies and approval warrants.
- **Full-screen Ask and Act (`/ask`) and governed AI backfill.** Run persisted multi-turn Ask threads with SSE delivery of generated answers and tool traces, inline sortable tables, inline SVG charts, chat-proposed schema updates, and warrant-gated batch AI field backfills under human RBAC enforcement.
- **Dense semantic embeddings and Hybrid RRF search.** Store normalized `real[]` embeddings in `crm_semantic_embeddings` with pure PostgreSQL 18 SQL `crm_cosine_similarity` (zero extension dependency), supporting OpenAI, OpenRouter, and Gemini `/v1/embeddings` plus a deterministic 256-dimension fallback.
- **Revival radar, buying-committee threading gaps, and knowledge dreaming.** Detect closed-lost deals entering their revival window, flag single-threaded high-value deals missing buying-committee roles, queue warm drafts into `/today`, synthesize recurring GTM learnings into `knowledge/workspace/gtm-learnings.md` with diff preview and human approval, generate zero-PII quarterly Evidence Drops, and run 3-step buyer journey simulations.
- **Knowledge and skills virtual filesystem and per-user memory.** Manage sales skills and workspace docs standalone at `/v1/filesystem/*` with private cross-chat memory (`crm_user_agent_memories`), or pair with an external `archway.kb.v1` knowledge server.
- **Standalone Slack connector and interactive approvals.** Deliver Block Kit meeting briefs, deal alerts, and interactive Approve and Reject cards verified with fail-closed `X-Slack-Signature` HMAC-SHA256 checks (`env:CRM_SLACK_SIGNING_SECRET`), `hooks.slack.com` host pinning, `team_id` binding, and replay deduplication. See [docs/SLACK-SETUP.md](docs/SLACK-SETUP.md).
- **BYO Apollo prospect discovery and enrichment, waterfall enrichers, and relationship intelligence.** Search Apollo without spending credits and confirm credit spend explicitly in `ApolloProspectModal` or via REST, chain Apollo, People Data Labs, Clearbit and Breeze, and custom webhook enrichers with SSRF guards, and compute 0 to 100 recency-decayed relationship strength scores, median reply hours, 30-day trends, and warm-intro team paths excluding `private` activities.
- **Spreadsheet-grade Directory, bounded CSV import and export, custom-object pagination, and Delivery & Operations Health.** Resize columns, pin primary columns, navigate grids with Arrow and Enter keys, import via 6 presets (`generic`, `hubspot`, `salesforce`, `folk`, `attio`, `apollo`) with strict RFC-4180 malformed CSV and invalid currency quarantine, unified opt-out and hard-bounce suppression, secondary email and domain preservation (`custom_fields.secondary_emails`, `custom_fields.secondary_domains`), list slug collision disambiguation, unkeyed duplicate deal preservation, and secondary association persistence in `crm_record_links`, export bounded filtered record sets server-side (`POST /v1/objects/:slug/export.csv` up to 50,000 rows or 25 MiB with exact integer `*_cents` minor units, completeness headers, and formula neutralization), paginate standard and custom objects across ties and NULL values with canonical `NULLS LAST` keyset cursors, inspect and resolve uncertain or `acknowledged_unadvanced` sequence dispatches and buyer-outbox retries on `/governance`, customize Record 360 layouts, manage provider-threaded email conversations (Gmail, Microsoft 365, IMAP/SMTP) with durable inbound/outbound direction, RFC `Message-ID` replies, cursor pagination, private `@mention` notes, and AI Copilot drafts, and run opt-in open and click tracking with Sequence A/B variants and multi-inbox rotation.
- **Interactive SVG analytics, forecasting, CPQ, and Buyer Deal Rooms.** Build multi-tab dashboards with `line`, `area`, `stacked_bar`, `bar`, `funnel`, and `pivot` SVG charts, time buckets, RBAC-scoped cross-object Company joins, `win_rate`, quarterly forecasts, multi-touch attribution, CPQ quotes with BigInt FX and multi-page Unicode PDF order forms, keyset-paginated DuckDB-compatible NDJSON snapshot exports, and live Buyer Quote Rooms and Pricing Estimators (`apps/portals`).
- **Chromium Browser Clipper extension (`apps/extension/`).** Clip Gmail threads, LinkedIn profiles, and company pages into Archway CRM over `/v1/mcp` (`crm_clip_upsert`) from a zero-dependency Apache-2.0 Manifest V3 popup and sidepanel.
- **Enterprise standalone administration.** Configure hierarchical sales teams, round-robin territory auto-assignment rules, custom RBAC policies, three-channel governance matrices, reversible soft-delete restore, SAML and OIDC SSO provider records, RFC 7643 and 7644 SCIM 2.0 provisioning (`crm_scim_*`), and a 6-app connector catalog (Stripe, Linear, Slack, Segment, Intercom, Snowflake).

## Documentation

- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) publishes the versioned `v2.7.0` migration and workflow compatibility matrix comparing Archway CRM against Attio, Folk, HubSpot Sales Hub, and Apollo with test and fixture references and explicit unsupported rows.
- [docs/KNOWN-LIMITATIONS.md](docs/KNOWN-LIMITATIONS.md) documents current operational limits, the forward-only upgrade and schema compatibility policy, and how to run Archway CRM independently on PostgreSQL 18 alone.
- [docs/MAILBOX-OAUTH-SETUP.md](docs/MAILBOX-OAUTH-SETUP.md) walks through Google Cloud Console (Gmail and Google Calendar) and Microsoft Entra ID (Microsoft 365 Graph Mail and Calendar) OAuth setup, exact scopes, redirect URIs, canonical hosted URLs, and sync troubleshooting.
- [docs/MIGRATING.md](docs/MIGRATING.md) walks through migrating from HubSpot, Attio, Folk, Apollo, and Salesforce, configuring BYO Apollo keys, loading the Chrome Clipper, and connecting MCP clients.
- [docs/SLACK-SETUP.md](docs/SLACK-SETUP.md) covers creating a standalone Slack App, forwarding `CRM_SLACK_*` environment variables, configuring `$secretRef` settings, fail-closed signature verification, and live workspace testing.
- [docs/BENCHMARKS.md](docs/BENCHMARKS.md) reports reproducible loopback HTTP and PostgreSQL 18.7 `FORCE RLS` query latencies at 500-company and 5,000-company scales, `client_query_batches` counts, Rust/WASM `crm-kernel` micro-benchmarks, and planned larger-scale benchmarks.
- [deploy/DEPLOY.md](deploy/DEPLOY.md) covers single-host Docker Compose installation, production HTTPS and provider setup, backups, logical restore verification, Delivery & Operations Health recovery, and cloud deployment on Vercel, Neon, and DigitalOcean.
- [docs/database.md](docs/database.md) explains PostgreSQL 18 `FORCE ROW LEVEL SECURITY` across 102 tenant tables (103 `public` tables including `crm_schema_migrations`), migrations `0001` through `0035`, and least-privilege role separation.
- [docs/LAUNCH-KIT.md](docs/LAUNCH-KIT.md) holds the Show HN post drafts, Product Hunt listing copy, GitHub release notes, X launch thread, 3-minute demo script, gallery captions, and release checklist.
- [docs/GTM-CAPTURE.md](docs/GTM-CAPTURE.md) and [docs/LEAD-EVENTS.md](docs/LEAD-EVENTS.md) cover inbound lead capture, routing, GTM scores, and web form subscriptions.
- [docs/RFC-PHASE-0.md](docs/RFC-PHASE-0.md) covers architecture, spike results, custom objects, and email lanes.
- [DESIGN.md](DESIGN.md) defines design tokens and component rules.
- [docs/OSS-RELEASE-CHECKLIST.md](docs/OSS-RELEASE-CHECKLIST.md) tracks open-source release verification gates, live-provider pre-release checks, and measured acceptance status.
- [CHANGELOG.md](CHANGELOG.md), [SECURITY.md](SECURITY.md), [CONTRIBUTING.md](CONTRIBUTING.md), and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) cover release history, security boundaries, contributor rules, and community standards.

## Workspace packages

- `crates/crm-kernel` compiles record-view Filter ASTs to parameterized PostgreSQL SQL with canonical `NULLS LAST` keyset cursors, evaluates Stage-Gate Blueprints and formulas, scores dedupe and relationship warmth, computes RFC 8785 digests, and scans for raw secrets.
- `packages/kernel-wasm` loads the WebAssembly build of `crm-kernel` in Node and browsers and builds `crm_kernel.wasm` automatically via `--if-missing` using local Rust or Docker.
- `packages/contracts` holds Zod request schemas, natural-language filter parsing, unified CSV and incumbent CRM importers with strict RFC-4180 quarantine and raw-tuple consent resolution, signed portal tokens, multi-page Unicode quote PDF rendering, and OIDC JWT verification.
- `packages/db` and `sql/` contain migrations `0001` through `0035` (102 `FORCE RLS` tables across 103 `public` tables), least-privilege role setup, database-enforced deal pipeline/stage validation (`crm_deals_validate_pipeline_stage`), durable email suppression and contact email identity tables (`crm_email_suppressions`, `crm_contact_email_identities`), resumable chunked CSV import manifests and row reconciliation (`crm_import_manifests`, `crm_import_manifest_rows`), provider-threaded mailbox sync metadata (`crm_mailbox_sync_events`), durable outbound mail intents (`crm_outbound_mail_intents`), atomic per-mailbox daily send caps (`crm_mailbox_daily_sends`), cross-process hourly agent mutation budgets (`crm_agent_mutation_budgets`), non-reclaimable `receipt_uncertain` REST idempotency receipts (`crm_rest_idempotency_keys`), transactional `crm_buyer_effect_outbox`, Delivery & Operations Health queries, standalone auth and local warrant tables, duration-aware booking availability with GiST exclusion constraints, quote delivery tracking, multi-pipeline administration, commercial eligibility lookups, hybrid RRF and semantic search, zero-write simulation, multi-agent leases, webhooks, RBAC, forecasting, CPQ, calendars, documents, and enterprise admin repositories.
- `packages/config` plans and applies `archway.crm.config.v1` starter packs with `$secretRef` validation.
- `packages/mail` implements 4 rep email adapters (Gmail recent-message 50-message initial bootstrap plus incremental history and multi-tick `nextPageToken` reconciliation, Microsoft 365 delta sync with `@removed` tombstones, `@odata.nextLink` continuation deferral, missing-checkpoint guard, Graph Draft-then-Send for standard outbound sends, and MIME `POST /me/sendMail` with deterministic RFC `Message-ID` for threaded replies, IMAP/SMTP, Cloudflare BCC with MIME decoding), Google Calendar and Microsoft 365 calendar adapters with per-calendar error detection and provider-specific retry and reconciliation (`archwayBookingId` and `transactionId`), 2 transactional transports (Resend, Amazon SES SigV4), and shared quote proposal email rendering.
- `packages/semantic-layer` exports the `crm_revenue` metrics group, integer-cents Pipeline Waterfall analytics, and DuckDB-compatible rollup SQL.
- `packages/flow-extension` ships the workflow extension manifest and 3 starter automation templates.
- `packages/mcp` runs the 94-tool MCP `2025-06-18` JSON-RPC 2.0 server (9 warrant-annotated high-risk tools), `PostgresLocalActionLedger`, and Action Ledger v2 client.
- `packages/sdk` exports `@archwayai/crm-sdk` (typed TypeScript client with automatic `Idempotency-Key` retries, agent budget tracking, and HMAC-SHA256 webhook signature verification).
- [`packages/sdk-python`](packages/sdk-python/README.md) exports the zero-dependency Python 3.10+ `archway-crm` SDK for core, v2.4, v2.5 multi-pipeline, and GTM Command Center routes.
- `packages/cli` provides `archway-crm` commands (`migrate`, `seed`, `import`, `validate`, `plan`, `apply`, `export`, `query`, `ask`, `fs`, `pipelines`, `gtm`, `eval`, `mcp-stdio`). All API commands default to `http://127.0.0.1:4201`.
- `packages/workers` runs the durable worker loop with fail-closed mailbox sweeps and a 15-minute default sync freshness window, execution-time commercial eligibility and outbound interlock checks, Temporal workflow specs, Ask v2.4, field backfills, dense embeddings, Slack connector, enrichment waterfalls, relationship intelligence, email tracking, enterprise admin, playbooks, reply-intent classification, transcript extraction, meeting prep, and AI shadow evaluations.
- `workers/bcc-router` forwards signed BCC mail with decoded MIME content from Cloudflare Email Routing to `/v1/mail/inbound/bcc`.
- `agent-pack/` bundles the verified `AGENTS.md`, `permissions.json`, `mcp.json`, `config.json`, and `archway.manifest.json`.
- `apps/api` serves the Hono control plane API on port `4201` (including `/v1/ops/delivery-health`, canonical hosted URL preflight, unified `DeliveryStatus` classification, and automatic `crm_buyer_effect_outbox` recovery).
- `apps/app` serves the Next.js 16 operator app (`/ask`, `/today`, `/pipeline`, `/inbox`, `/directory/[slug]`, `/records/[slug]/[id]`, `/reports`, `/catalog`, `/governance` with `DeliveryHealthPanel`, and `ApolloProspectModal`) on port `3020`.
- `apps/portals` serves the Astro 5 buyer portals (`/q/[token]`, `/apply/[token]`, `/book/[token]`, `/estimate/[token]`) on port `4321`.
- `apps/extension` builds the zero-dependency Apache-2.0 Manifest V3 Chromium Browser Clipper extension.
