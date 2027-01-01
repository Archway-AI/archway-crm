# Open-source launch kit (Show HN and Product Hunt)

This document holds ready-to-publish copy, verified engineering measurements, the 3-minute flagship launch demo script, gallery captions, and the release-tag checklist for Archway CRM `v2.7.0`. Public tagging and external posts remain held until operator sign-off.

## Core positioning

Self-hosted, extensible, agent-native B2B CRM on Postgres for technical founders. Own your customer data and run your sales pipeline with AI you control.

## Show HN title

Primary title (69 characters, under the 80-character limit):

`Show HN: Archway CRM, a self-hosted, agent-native B2B CRM on Postgres`

Alternative titles:

1. `Show HN: Archway CRM, a self-hosted Apache-2.0 B2B CRM on Postgres 18` (69 chars)
2. `Show HN: Self-hosted, agent-native B2B CRM on single Postgres 18 and MCP` (72 chars)

## Show HN first comment (engineering walkthrough)

Hi HN. I built Archway CRM because technical founders who wanted to self-host a B2B CRM had to pick between proprietary SaaS, AGPL open-core trees with `ee/` paywalls, or multi-service stacks that require Redis, Kafka, and runtime DDL for custom objects.

Archway CRM is clean-room Apache-2.0 with zero `ee/` or `enterprise/` directories. Both `scripts/check-invariants.mjs` and `cargo-deny` enforce that rule in CI. The entire self-hosted stack runs on a single PostgreSQL 18 database with no Redis, Kafka, or Temporal required.

Here are the architectural choices and measured facts from the current release candidate on `main`:

1. **Compiled record-view queries via Rust and WebAssembly (`crates/crm-kernel`).** Record-view filters, natural-language query filters, custom-object sorts, and MCP record queries parse into a typed Filter AST and compile inside a Rust/WASM kernel to parameterized SQL with canonical `NULLS LAST` keyset cursors. Application endpoints outside record views (such as pipeline boards and quarterly forecasts) execute parameterized SQL directly in `packages/db` repositories.
2. **94 forced-RLS PostgreSQL 18 tables (`0001` through `0031`).** The runtime connects as `crm_app` (`NOSUPERUSER NOBYPASSRLS`) and refuses to start under a superuser or `BYPASSRLS` role. Tenant policies wrap `public.archway_org_id()` inside a scalar subquery so PostgreSQL 18 hoists tenant lookup into a per-statement `InitPlan`. REST write `Idempotency-Key` receipts persist in PostgreSQL (`crm_rest_idempotency_keys`) so retries survive process restarts and payload mismatches fail closed with `409 IDEMPOTENCY_KEY_REUSED`. Custom objects and custom fields never run runtime `CREATE TABLE` or `ALTER TABLE`. Records store JSONB alongside a typed `crm_field_index` side-index so `pg_catalog` stays `O(1)`.
3. **Default-deny 94-tool MCP server with single-use approval warrants.** Scoped agent keys (`acrm_ag.<org>.<hex>`) start with zero tools until explicitly listed by exact tool name in `allowed_tools`, and persistent writes must go through `/v1/mcp`. Nine high-risk actions (closing a deal to `closed_won`, issuing a quote, sending external email, bulk mutations, merges, and destructive pipeline edits) require a target-bound, input-digest-bound single-use warrant. Standalone installs issue these locally from PostgreSQL (`crm_local_warrants`, `war_local_v1.*`) and resolve them inside `/governance?warrant=<actionId>` with zero external dependencies, or pair with an external Action Ledger.
4. **Dependable day-one founder workflows.** Archway CRM ships non-destructive CSV migrations with `dry_run` preview, Attio and Apollo UI import presets, full filtered streaming CSV export (`POST /v1/objects/:slug/export.csv` with formula-injection neutralization), locale-aware currency parsing, and operational opt-out suppression (`consent_state = 'withdrawn'`), two-step BYO Apollo search and credit-confirmed enrichment, durable cadence dispatch claims (`crm_cadence_dispatch_claims`), Gmail paginated history recovery with degraded-health cadence gating, CPQ quotes with `%PDF-1.4` rendering and HMAC-signed Astro 5 Buyer Deal Rooms, idempotent quote acceptance, atomic PostgreSQL GiST booking exclusions, and an Apache-2.0 Manifest V3 Chrome Clipper (`apps/extension`). General DAG workflows, B2C CDP, bulk email campaigns, and ticket SLA helpdesks stay out of scope.
5. **Measured end-to-end HTTP performance and compact API contract.** Across 5 fresh isolated trials on PostgreSQL 18.7 (`FORCE RLS`) over real loopback HTTP TCP (`http.createServer` + `fetch()`) with PostgreSQL reached over an encrypted LAN SSH tunnel (`SELECT 1` p50 `3.69 ms`), `POST /v1/objects/company/query` (`LIMIT 50`) ran at `7.21 ms` p50 (`8.89 ms` p95) at 500 companies and `9.05 ms` p50 (`10.39 ms` p95) at 5,000 companies, `POST /v1/objects/subscription/query` ran at `11.51 ms` p50 (`13.45 ms` p95) across 205 custom records, and `GET /v1/pipelines/board` ran at `9.84 ms` p50 at 500 companies (60 deals) and `30.25 ms` p50 at 5,000 companies (600 deals). Rust/WASM `compileViewQuery` averages `20.66 us` (`48,397 ops/s`) on Apple M3. Full tables, `EXPLAIN (ANALYZE, BUFFERS)` limits, and reproduction commands live in `docs/BENCHMARKS.md`. `/v1/openapi.json` serves 228 paths and 284 operations in 14,322 gzipped bytes (`14.0 KiB`).

### Live verification receipts

We verified both the 12-journey founder acceptance suite (`scripts/verify-founder-journey.mjs`, gated in CI) and the single-host Docker Compose stack against PostgreSQL 18.7:

- **12-journey founder acceptance suite (`pnpm run verify:founder`).** Ran all 12 journeys over live loopback HTTP TCP against PostgreSQL 18.7 with least-privilege `NOSUPERUSER NOBYPASSRLS` across all 94 `FORCE RLS` tables and zero sample mode (`12/12 PASS`): empty workspace bootstrap (`sales` pipeline with 6 stages, 0 demo records), HubSpot migration (`$5M` prospect `arr_cents=null`, opt-out `withdrawn`, `1.234,56 EUR` as `123456` cents, `$100k` Negotiation deal at `8000` bps and `$80k` weighted forecast), non-destructive partial re-import, two-step Apollo search and credit-confirmed enrichment, `/v1/clipper/upsert` deduplication, Gmail 503 pagination and live catch-up recovery persisted through real HTTP `POST /v1/mailboxes/:id/sync` with `deferred_mailbox_unhealthy` cadence gating (0 outbound sends while degraded), cadence opt-out suppression and `$5M` prospect dispatch, quote email delivery to sanitized buyer room and `%PDF-1.4` download and acceptance, concurrent idempotent acceptance and `[201, 409]` atomic booking protection, standalone agent warrant approval (`/governance?warrant=act_local_...` to `war_local_v1` to `closed_won`, plus `403 INVALID_WARRANT` on single-use replay), 205-record custom-object pagination with non-increasing ordering across rows `0..149` and `NULLS LAST` across `150..204`, and full filtered CSV export (with formula-injection neutralization) plus cross-restart durable PostgreSQL `Idempotency-Key` replay and `409 IDEMPOTENCY_KEY_REUSED` mismatch rejection across two independent API instances.
- **Single-host Docker Compose boot (`./deploy/single-host/up.sh --seed`).** Built all 4 images, applied migrations, seeded the `b2b-core` workspace, verified fail-closed standalone sign-in (`401 AUTH_REQUIRED` unauthenticated, `409 ALREADY_INITIALIZED` on repeat setup), and brought all 5 containers (`postgres`, `crm-api`, `crm-worker`, `crm-app`, `crm-portals`) to `healthy`.

Try it locally with `./deploy/single-host/up.sh --seed` (or omit `--seed` for an empty workspace) or browse the live preview at `https://crm.archwayai.com`. Happy to answer questions on the Rust/WASM Filter AST, PostgreSQL 18 `FORCE RLS`, or how single-use MCP warrants bound agent writes.

## 3-minute flagship launch demo script

Record at 2880x1800 or 1920x1080 with clean browser tabs and a terminal showing the MCP client. This walkthrough proves the core founder promise: an AI agent prepares commercial work, a human approves the single-use warrant in the browser, and the buyer closes the deal through a signed buyer room.

| Timestamp | Screen | Action and narration |
| --- | --- | --- |
| `0:00 to 0:25` | Terminal + `/today` | Show the running single-host stack (`postgres`, `crm-api`, `crm-worker`, `crm-app`, `crm-portals`) and open `/today` and `/pipeline`. State the premise: self-hosted Apache-2.0 B2B CRM on one Postgres 18 database, with a scoped AI agent connected over MCP. |
| `0:25 to 1:00` | Cursor or Claude Desktop (MCP) + `/pipeline` | Ask the scoped agent to draft and issue a quote for an active deal in `Negotiation` (or advance the deal). The agent calls `crm_issue_quote` over `/v1/mcp`. Show the tool response pausing at `governed: "pending_approval"` with `actionId: "act_local_..."` and deep link `/governance?warrant=act_local_...`. Emphasize that the agent cannot send customer email or close a deal without a human-minted warrant. |
| `1:00 to 1:40` | `/governance?warrant=act_local_...` | Open the deep link in the operator browser. Inspect the pending warrant card showing the exact target quote or deal, recipient email, amount, and requesting agent slug. Click **Approve** to mint the single-use, target-bound `war_local_v1` warrant token. |
| `1:40 to 2:20` | Captured outbound email + Buyer Deal Room (`/q/pt1....`) | Redeem the warrant (completing the governed send) and open the outgoing quote email. Click the signed **Review & Accept Quote** link to open the Astro 5 Buyer Deal Room (`/q/pt1....`), and click **Download PDF** to verify the multi-page `%PDF-1.4` order form renders cleanly with zero internal delivery metadata exposed. |
| `2:20 to 2:50` | Buyer Deal Room and `/pipeline` | Enter the buyer's name, email, and PO number in the Buyer Deal Room and click **Accept Quote**. Switch back to `/pipeline` and refresh: the deal moved atomically to the pipeline's won stage, the quote status is `accepted`, and the warrant in `/governance` is marked `consumed` (replaying it fails closed with `403 INVALID_WARRANT`). |
| `2:50 to 3:00` | GitHub README | Show the one-command self-host command (`./deploy/single-host/up.sh`) and link to `docs/MIGRATING.md` and `docs/BENCHMARKS.md`. |

## Product Hunt listing draft

### Tagline

`Own your customer data. Run your sales pipeline with AI you control.`

### Short description (236 characters, max 260)

`Self-hosted, agent-native B2B CRM on PostgreSQL 18 under Apache-2.0 with zero ee/ paywalls. Run non-destructive CSV migrations, Buyer Deal Rooms, durable sequences, and 94 MCP agent tools gated behind single-use human approval warrants.`

### Maker first comment

Hey Product Hunt. We built Archway CRM for technical founders and B2B teams that want to own their customer data and run their sales pipeline with AI they control, under a clean-room Apache-2.0 license with zero enterprise paywall folders.

One command (`./deploy/single-host/up.sh --seed`, or omit `--seed` for an empty workspace) boots PostgreSQL 18, the Hono API, the Rust/WASM filter kernel, the background worker, the Next.js 16 operator app, and the Astro 5 Buyer Deal Room portals on a single host. There is no Redis, Kafka, or Temporal required.

What ships in `v2.7.0`:

- **Human-approved AI agents via local PostgreSQL warrants.** Connect Claude Desktop, Cursor, or custom agents over `/v1/mcp` or `archway-crm mcp-stdio` with exact-name tool allowlists and hourly mutation budgets. When an agent requests a quote send or a `closed_won` move, you inspect the exact payload on `/governance?warrant=<actionId>` and approve a single-use `war_local_v1` warrant in one click.
- **Quotes, `%PDF-1.4` exports, Buyer Deal Rooms, and atomic booking links.** Send quotes with signed buyer-room and PDF links, record idempotent buyer acceptance that moves deals to your pipeline's won stage, and protect scheduling slots against double-booking with PostgreSQL GiST exclusion constraints.
- **Dependable daily sales workflows.** Run non-destructive CSV migrations from HubSpot, Salesforce, Attio, Folk, and Apollo with `dry_run` preview and operational opt-out suppression, search and enrich prospects through two-step BYO Apollo confirmation, run durable multi-inbox sequences, and clip LinkedIn and Gmail records with the Apache-2.0 MV3 Chrome Clipper.

Try the live preview at `https://crm.archwayai.com` or self-host from GitHub. Let us know which sales workflows you want to run safely with MCP next.

### Ordered gallery captions

Upload the five verified images from `docs/assets/` in this order:

1. **Today workspace (`/today`).** `docs/assets/crm-today-workspace.png` (2880x1800, 117 KB) shows pending quote approvals, rotting deal SLA alerts, and prioritized follow-up tasks.
2. **B2B Sales pipeline board (`/pipeline`).** `docs/assets/crm-pipeline-board.png` (2880x1800, 92 KB) shows weighted revenue totals, stage probabilities, Stage-Gate Blueprints, and rotting SLA indicators.
3. **Ask and Act (`/ask`).** `docs/assets/crm-ask-workspace.png` (2880x1800, 126 KB) combines compiled deal tables, inline SVG charts, grounded record citations, and approval-gated action cards.
4. **Companies directory (`/directory/company`).** `docs/assets/crm-directory-companies.png` (2880x1800, 70 KB) shows spreadsheet navigation, saved views, natural-language filters, and non-destructive CSV import from HubSpot, Attio, Folk, Apollo, and Salesforce.
5. **Interactive Buyer Deal Room (`/q/[token]`).** `docs/assets/crm-deal-room-portal.png` (1440x900, 68 KB) runs on Astro 5 with HMAC-signed tokens, live quote line items, downloadable `%PDF-1.4` quotes, and shared mutual action plans.

## Release tag checklist (held for operator approval)

Do not execute these release commands until the operator gives explicit go-ahead:

1. Confirm `main` CI is green across `rust-and-wasm`, `next-app`, `workspace`, `typescript-and-postgres18`, and `standalone`, and confirm `pnpm run verify:founder` passes `12/12` against PostgreSQL 18.
2. Complete the remaining operator gates listed in `docs/OSS-RELEASE-CHECKLIST.md` (including single-host restore verification on `0001` through `0031` and any authorized live-provider checks).
3. Confirm `CHANGELOG.md` has an accurate dated `[2.7.0]` section aligned with the merged PRs.
4. Cut the annotated release tag:
   ```sh
   git tag -a v2.7.0 -m "Archway CRM v2.7.0"
   git push origin v2.7.0
   ```
5. Wait for `.github/workflows/release-images.yml` to publish multi-arch (`linux/amd64`, `linux/arm64`) images to `ghcr.io/archway-ai/crm-{api,worker,app,portals}` tagged `2.7.0`, `2.7`, `2`, and `latest`.
6. Publish the GitHub Release for `v2.7.0`, then post Show HN and Product Hunt with the 3-minute demo recording, the five gallery screenshots, and links to `docs/MIGRATING.md` and `docs/BENCHMARKS.md`.
