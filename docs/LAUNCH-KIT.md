# Open-source launch kit (Show HN and Product Hunt)

This document holds ready-to-publish copy, verified engineering measurements, gallery captions, and the release-tag checklist for Archway CRM `v2.7.0`. Public tagging and external posts remain held until operator sign-off.

## Show HN title options

Pick one concise factual title under 80 characters:

1. `Show HN: Archway CRM, an Apache-2.0 B2B CRM on Postgres 18, Rust/WASM, and MCP` (78 chars)
2. `Show HN: Self-hosted Apache-2.0 B2B CRM on single Postgres 18 and 94-tool MCP` (77 chars)
3. `Show HN: Clean-room Apache-2.0 B2B CRM with Rust/WASM queries and FORCE RLS` (75 chars)

## Show HN first comment (engineering walkthrough)

Hi HN. I built Archway CRM because self-hosting a B2B CRM meant choosing between proprietary SaaS, AGPL open-core trees with `ee/` paywalls, or multi-service stacks that require Redis, Kafka, and runtime DDL for custom objects.

Archway CRM is clean-room Apache-2.0 with zero `ee/` or `enterprise/` directories. Both `scripts/check-invariants.mjs` and `cargo-deny` enforce that rule in CI. The entire self-hosted stack runs on a single PostgreSQL 18 database with no Redis, Kafka, or Temporal required.

Here are the architectural decisions and measured facts from the current release candidate on `main`:

1. **Zero raw SQL interpolation via Rust and WebAssembly (`crates/crm-kernel`).** Every UI filter, natural-language query, API filter, and AI agent query parses into a typed Filter AST and compiles inside a Rust and WebAssembly kernel before touching PostgreSQL. One parameterized SQL compiler runs across Node, the API, and tests.
2. **93 PostgreSQL 18 `FORCE ROW LEVEL SECURITY` tables (`0001` through `0029`).** The runtime connects as `crm_app` (`NOSUPERUSER NOBYPASSRLS`) and refuses to start under a superuser or `BYPASSRLS` role. Every tenant policy wraps `public.archway_org_id()` inside a scalar subquery so PostgreSQL 18 hoists tenant lookup into a per-statement `InitPlan`. Custom objects and custom fields never execute runtime `CREATE TABLE` or `ALTER TABLE`. Records store JSONB alongside a typed `crm_field_index` side-index so `pg_catalog` stays `O(1)`.
3. **Default-deny 94-tool MCP server with single-use approval warrants.** Scoped agent keys (`acrm_ag.<org>.<hex>`) start with zero tools until explicitly listed by exact tool name in `allowed_tools`, and persistent writes must go through `/v1/mcp`. Nine high-risk actions (closing a deal to `closed_won`, issuing a quote, sending external email, bulk mutations, merges, and destructive pipeline edits) require a target-bound, input-digest-bound single-use warrant. Standalone installs issue these locally from PostgreSQL (`crm_local_warrants`, `war_local_v1.*`) with zero external dependencies, or pair with an external Action Ledger.
4. **Full B2B GTM stack out of the box.** Archway CRM includes multi-pipeline customization with Stage-Gate Blueprints, CPQ quotes with BigInt FX and multi-page Unicode `%PDF-1.4` rendering, Astro 5 Buyer Deal Rooms (`/q/`, `/apply/`, `/book/`, `/estimate/` with `frame-ancestors` CSP on embeds), multi-inbox sequences with RFC 8058 unsubscribe and customer or critical-ticket interlocks, an Apache-2.0 Manifest V3 Chrome Clipper (`apps/extension`, packaged with `pnpm --filter @archwayai/crm-extension package`), and CSV importers for HubSpot, Attio, Folk, Apollo, and Salesforce.
5. **Measured single-RTT runtime and compact API contract.** Across 5 isolated runs on PostgreSQL 18.7 (`FORCE RLS` as `crm_app`) and Apple M6, pipelined 1-RTT reads average 1.72 ms on `GET /v1/today` (2.40 ms p95), 1.30 ms on `GET /v1/pipelines/board` (1.74 ms p95), and 0.73 ms on `POST /v1/objects/company/query` (1.05 ms p95), while Rust/WASM `compileViewQuery` compiles compound Filter ASTs in 15.98 us (62,559 ops/s). Full tables and reproduction commands live in `docs/BENCHMARKS.md`. `/v1/openapi.json` serves 216 paths and 271 operations in 14,480 gzipped bytes (`14.1 KiB`).

### Live Docker Compose verification receipts

We verified `./deploy/single-host/up.sh --seed` end to end against a clean PostgreSQL 18 volume before cutting the release candidate:

- **Cold boot and seed.** 161.41 seconds to build all 4 images, run migrations `0001` through `0029`, seed the `b2b-core` SaaS workspace (`sales` pipeline, `subscription` custom object, `active_subscriptions` view, 3 companies including `acmecloud.io`, 3 deals, 2 subscriptions, 1 quote, and signed buyer portal links), and bring all 5 containers (`postgres`, `crm-api`, `crm-worker`, `crm-app`, `crm-portals`) to `healthy`.
- **Fail-closed standalone auth.** Unauthenticated `GET /api/crm/metadata` returned `401 AUTH_REQUIRED`. Unauthenticated `GET /today` returned `200 text/html` rendering first-run setup. `POST /api/auth/standalone/setup` returned `201` with an AES-256-GCM encrypted `HttpOnly` cookie, and a second setup call returned `409 ALREADY_INITIALIZED`.
- **Standalone local warrants.** Human admin `POST /api/crm/deals/:id/request-stage-approval` to `closed_won` returned `200` with `status: "approved"` and a local receipt (`rcpt_local_*`). A scoped agent calling MCP `crm_advance_deal_stage` paused at `pending_approval` (`act_local_*`), the admin approved it to mint a `war_local_v1.*` token, and `PATCH /api/crm/objects/deal/records/:id` with `x-archway-warrant` closed the deal to `closed_won` with zero external Action Ledger.
- **Quotes, PDFs, portals, and MCP.** Approving the seeded quote returned `status: "sent"` with `rcpt_local_*`. Both `/v1/public/quotes/:token/pdf` and portal `/api/quote-pdf/:token` returned 2,903-byte `%PDF-1.4` files. All demo and seeded portal routes returned `200` with `Content-Security-Policy: frame-ancestors` on `/estimate/demo?embed=1`. `scripts/smoke-standalone.mjs` passed, and `/v1/mcp` returned all 94 tools plus live `company` and `subscription` records.

Try it locally with `./deploy/single-host/up.sh --seed` or browse the live preview at `https://crm.archwayai.com`. Happy to answer questions on the Rust and WASM Filter AST, PostgreSQL 18 `FORCE RLS` internals, or how we bound MCP agent writes.

## Product Hunt listing draft

### Tagline (53 characters, max 60)

`Apache-2.0 B2B CRM on Postgres 18, Rust/WASM, and MCP`

### Short description (237 characters, max 260)

`Self-hosted Apache-2.0 B2B CRM on a single PostgreSQL 18 database with zero ee/ paywalls. Compiles every filter through Rust and WebAssembly, isolates 93 FORCE RLS tables, and gates 94 MCP agent tools behind single-use approval warrants.`

### Maker first comment

Hey Product Hunt. We built Archway CRM for technical founders and B2B teams that want to own their revenue stack under a clean-room Apache-2.0 license with zero enterprise paywall folders.

One command (`./deploy/single-host/up.sh --seed`) boots PostgreSQL 18, the Hono API, the Rust and WebAssembly query kernel, the background worker, the Next.js 16 operator app, and the Astro 5 Buyer Deal Room portals on a single host. There is no Redis, Kafka, or Temporal required.

What ships in `v2.7.0`:

- **Standalone email and password login plus local approval warrants.** Create your initial admin account on first boot and close deals or issue quotes with local PostgreSQL-backed single-use warrants (`crm_local_warrants`), with zero external auth or ledger servers required.
- **94-tool default-deny MCP server.** Connect Claude Desktop, Cursor, or custom agents over `/v1/mcp` or `archway-crm mcp-stdio` with exact tool allowlists, hourly mutation budgets, and human approval cards before any deal closes or quote sends.
- **Full B2B GTM workflows.** Run customizable pipelines with Stage-Gate Blueprints, interactive CPQ quotes and `%PDF-1.4` exports, signed Buyer Deal Rooms, multi-inbox sequences, an Apache-2.0 MV3 Chrome Clipper for LinkedIn and Gmail, and five-minute CSV migration from HubSpot, Attio, Folk, and Apollo (`docs/MIGRATING.md`).

Try the live demo at `https://crm.archwayai.com` or self-host from GitHub. Let us know which CRM workflows you want to automate safely with MCP next.

### Ordered gallery captions

Upload the five verified images from `docs/assets/` in this order:

1. **Today workspace (`/today`).** `docs/assets/crm-today-workspace.png` (2880x1800, 117 KB) shows pending quote approvals, rotting deal SLA alerts, and prioritized follow-up tasks.
2. **B2B Sales pipeline board (`/pipeline`).** `docs/assets/crm-pipeline-board.png` (2880x1800, 92 KB) shows weighted revenue totals, stage probabilities, Stage-Gate Blueprints, and rotting SLA indicators.
3. **Ask and Act (`/ask`).** `docs/assets/crm-ask-workspace.png` (2880x1800, 126 KB) combines SQL-compiled deal tables, inline SVG charts, grounded record citations, and approval-gated action cards.
4. **Companies directory (`/directory/company`).** `docs/assets/crm-directory-companies.png` (2880x1800, 70 KB) shows spreadsheet navigation, saved views, natural-language filters, and CSV import from HubSpot, Attio, Folk, and Apollo.
5. **Interactive Buyer Deal Room (`/q/[token]`).** `docs/assets/crm-deal-room-portal.png` (1440x900, 68 KB) runs on Astro 5 with HMAC-signed tokens, live quote line items, downloadable `%PDF-1.4` quotes, and shared mutual action plans.

## Release tag checklist (held for operator approval)

Do not execute these release commands until the operator gives explicit go-ahead:

1. Confirm `main` CI is green across `rust-and-wasm`, `next-app`, `workspace`, `typescript-and-postgres18`, and `standalone`.
2. Confirm `CHANGELOG.md` has a dated `[2.7.0]` section and `docs/OSS-RELEASE-CHECKLIST.md` items are verified.
3. Cut the annotated release tag:
   ```sh
   git tag -a v2.7.0 -m "Archway CRM v2.7.0"
   git push origin v2.7.0
   ```
4. Wait for `.github/workflows/release-images.yml` to publish multi-arch (`linux/amd64`, `linux/arm64`) images to `ghcr.io/archway-ai/crm-{api,worker,app,portals}` tagged `2.7.0`, `2.7`, `2`, and `latest`.
5. Publish the GitHub Release for `v2.7.0`, then post Show HN and Product Hunt with the five gallery screenshots and the `docs/MIGRATING.md` link.
