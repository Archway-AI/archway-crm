# Open-source launch kit (Show HN, GitHub Release, X, and Product Hunt)

This document holds ready-to-publish copy, verified measurements, the 3-minute flagship demo script, gallery captions, and the release-tag checklist for Archway CRM `v2.7.0`. Public tagging and external posts remain held until operator sign-off.

## Core positioning

Archway CRM is an Apache-2.0, self-hosted B2B CRM for technical founders who want to own their customer data and let AI agents operate their sales pipeline under human approval.

- **Own your data.** PostgreSQL 18 (`95` `FORCE ROW LEVEL SECURITY` tables across `32` migrations), bounded CSV and NDJSON exports, permissive Apache-2.0 license, zero `ee/` paywalls.
- **Run your sales process.** Contacts, companies, deals, custom objects, tasks, mailbox sync, CPQ quotes, and Astro 5 Buyer Deal Rooms.
- **Control your agents.** `94` MCP tools (`9` warrant-annotated high-risk tools gated conditionally behind single-use approval warrants), `/governance?warrant=<actionId>` approval inbox, `shadow` and `sandbox` simulation parity (`simulated: true`), and audit history.
- **Bring your providers.** Connect your own Gmail, Microsoft 365, IMAP/SMTP, Resend, AWS SES, Apollo, Slack, and AI models behind `$secretRef` pointers without a bundled contact database.

## Show HN title

Primary title (77 characters, under the 80-character limit):

`Show HN: Archway CRM - Self-hosted Postgres CRM with approval-gated AI agents`

Alternative titles:

1. `Show HN: Archway CRM - Apache-2.0 self-hosted Postgres 18 CRM with MCP warrants` (79 chars)
2. `Show HN: Self-hosted Postgres 18 B2B CRM with approval-gated AI agents` (70 chars)

## Show HN first comment (engineering walkthrough)

Hi HN. I built Archway CRM for technical founders who want to own their customer data in PostgreSQL and let AI agents operate their sales pipeline under explicit human approval, under a clean-room Apache-2.0 license with zero `ee/` paywalls and no Redis, Kafka, or Temporal requirement.

Run an empty local workspace in one command (`./deploy/single-host/up.sh`), or pass `--seed` to load the `b2b-core` SaaS demo workspace. Initial install boots a local loopback stack with sandbox mail and `CRM_DISABLE_AUTOMATED_OUTBOUND=1`. Production HTTPS origins, provider credentials, backups, and restore verification live in `deploy/DEPLOY.md` and `docs/SLACK-SETUP.md`.

Here are the architectural details and measured facts on `main`:

1. **95 `FORCE ROW LEVEL SECURITY` PostgreSQL 18 tables across 32 migrations (`sql/0001` through `sql/0032_buyer_effect_outbox.sql`).** The API and worker connect as `crm_app` (`NOSUPERUSER NOBYPASSRLS`) and refuse to boot under a superuser or `BYPASSRLS` role. Tenant policies wrap `public.archway_org_id()` in a scalar subquery so PostgreSQL 18 hoists tenant lookup into a per-statement `InitPlan`. Custom objects and fields never run runtime `CREATE TABLE` or `ALTER TABLE`; records store JSONB alongside a typed `crm_field_index` side-index so `pg_catalog` stays `O(1)`. Logical restore verification runs via `deploy/single-host/verify-restore.sql` and `scripts/test-restore-check.sh`.
2. **Rust and WebAssembly query compiler (`crates/crm-kernel`).** Record-view filters, natural-language query filters, custom-object sorts, and MCP record queries parse into a typed Filter AST and compile inside `crm_kernel.wasm` to parameterized SQL with canonical `NULLS LAST` keyset cursors (`20.66 us` avg, `48,397 ops/s` on Apple M3). `pnpm run build` compiles `crm_kernel.wasm` automatically via `--if-missing` using local `cargo` or Docker (`rust:1.100.1-slim`). Application endpoints outside record views execute parameterized SQL directly in `packages/db`.
3. **94 MCP tools with 9 warrant-annotated high-risk gates.** Scoped agent keys (`acrm_ag.<org>.<hex>`) default to zero tools until exact names are listed in `allowed_tools`, and persistent writes route through `/v1/mcp`. Nine warrant-annotated high-risk tools (such as `crm_issue_quote`, `crm_advance_deal_stage` to `closed_won`, `crm_propose_merge`, batch backfills, and destructive pipeline edits) pause conditionally until a human approves a single-use, target-bound, digest-bound warrant (`war_v1` or standalone PostgreSQL `war_local_v1`) in `/governance?warrant=<actionId>`. Sandbox and shadow sends stay labeled `simulated: true` across API, events, and UI.
4. **Operational reliability and solo-founder recovery without raw SQL.**
   - **Mailbox fail-closed safety:** disconnected Gmail, Microsoft 365, and IMAP mailboxes fail closed with `503 MAILBOX_CREDENTIALS_UNAVAILABLE`; M365 `@odata.nextLink` continuation pages hold automated outreach until drained; Gmail uses paginated reply-first history recovery.
   - **Transactional buyer effects:** quote acceptances and confirmed bookings enqueue into `crm_buyer_effect_outbox` inside the business transaction with `lease_id` fencing and an automatic `crm-api` recovery loop (`crm_buyer_effect_due_orgs`), so transient mail or calendar outages cannot lose accepted quotes or confirmed bookings. Quote expiration and currency checks run inside the locked acceptance transaction, and duration-aware booking availability pairs with a PostgreSQL `btree_gist` exclusion constraint.
   - **Solo-founder Delivery & Operations Health (`/governance`):** `GET /v1/ops/delivery-health` exposes uncertain cadence dispatch claims, pending or dead-lettered buyer outbox items, unhealthy mailboxes, waiting warrants, and consent holds, with 1-click **Confirm sent**, **Release & retry** (after a 60-second cooldown), and **Retry now** actions.
   - **Durable REST idempotency and 100% `/v1` OpenAPI coverage:** `crm_rest_idempotency_keys` stores 15-minute receipts with 512 KiB bounded streaming capture (`x-idempotency-body-omitted: true` compact receipts above 512 KiB), 20-second lease heartbeats, zero double-execution on receipt failure, `5xx` claim release so transient server errors can be retried safely (`401`, `403`, `408`, and `429` also stay uncached), `409 IDEMPOTENCY_KEY_REUSED` conflict checks, and `409 IDEMPOTENCY_REQUEST_IN_PROGRESS` on concurrent or incomplete claims. `/v1/openapi.json` documents 309 paths and 372 total operations (`366/366` live `/v1` operations verified automatically against live Hono `app.routes`, 37,523 bytes gzipped locally).
   - **CSV migration, bounded export, and BYO enrichment:** unified CSV normalization covers 6 sources (`generic`, `hubspot`, `salesforce`, `folk`, `attio`, `apollo` with 18 bundled sample CSVs), authoritative external IDs with explicit conflict reporting, server-backed `dry_run: true` previews, and sticky `withdrawn` consent (caveat: multi-value Attio domains and emails import the primary domain and email first). `POST /v1/objects/:slug/export.csv` exports up to 50,000 rows or 25 MiB per request with RBAC row scoping, field masking, formula neutralization, and exact completeness headers (`X-Export-Row-Count`, `X-Export-Truncated`, `X-Export-Limit-Rows`, `X-Export-Limit-Bytes`). Apollo prospecting (`ApolloProspectModal` and REST API) is strictly BYO credentials (`env:CRM_ENRICH_APOLLO_KEY`) with zero-credit search and credit-confirmed enrich, not a bundled contact database. General DAG workflows, B2C CDP, bulk email campaigns, and ticket SLA helpdesks stay out of scope.
5. **Measured single-host performance and honest verification scope.** Across 5 isolated trials on PostgreSQL 18.7 (`FORCE RLS`) over real loopback HTTP TCP (`http.createServer` + `fetch()`) with PostgreSQL over a LAN SSH tunnel (`SELECT 1` p50 `3.69 ms`), `POST /v1/objects/company/query` (`LIMIT 50`) ran at `7.21 ms` p50 (`8.89 ms` p95) at 500 companies and `9.05 ms` p50 (`10.39 ms` p95) at 5,000 companies; `GET /v1/pipelines/board` ran at `9.84 ms` p50 (60 deals) and `30.25 ms` p50 (600 deals). Larger 50,000-company / 250,000-contact / 1,000,000-activity concurrent scale benchmarks are planned post-release work (`docs/BENCHMARKS.md`). Automated verification (`pnpm run verify:founder` 27-journey suite + `pnpm run verify:ui:prod` live-API headless Chromium E2E with zero preview fallback) runs against real PostgreSQL 18, real loopback HTTP, and real Chromium with deterministic local adapters for external providers; live Gmail, M365, Apollo, and Slack account checks stay tracked as operator pre-release gates in `docs/OSS-RELEASE-CHECKLIST.md`.

Try it locally (`./deploy/single-host/up.sh` or `./deploy/single-host/up.sh --seed`) or inspect the live preview at `https://crm.archwayai.com`. Happy to answer questions about the Rust/WASM Filter AST, PostgreSQL 18 `FORCE RLS`, the buyer-effect outbox, or single-use MCP warrants.

## 3-minute flagship launch demo script

Record at 2880x1800 or 1920x1080 with clean browser tabs and a terminal showing the MCP client. This walkthrough demonstrates a founder importing a pipeline, approving an agent-proposed quote, receiving buyer acceptance, and verifying operational health.

| Timestamp | Screen | Action and narration |
| --- | --- | --- |
| `0:00 to 0:25` | Terminal + `/today` | Show the running single-host stack (`postgres`, `crm-api`, `crm-worker`, `crm-app`, `crm-portals`) and open `/today` and `/pipeline`. State the positioning: Apache-2.0 self-hosted B2B CRM on PostgreSQL 18 where AI agents operate your pipeline under human approval. |
| `0:25 to 1:00` | Cursor or Claude Desktop (MCP) + `/pipeline` | Ask the scoped agent to draft and issue a quote for an active deal in `Negotiation`. The agent calls `crm_issue_quote` over `/v1/mcp`. Show the response pausing at `governed: "pending_approval"` with `actionId: "act_local_..."` and deep link `/governance?warrant=act_local_...`. |
| `1:00 to 1:35` | `/governance?warrant=act_local_...` | Open the deep link in the operator browser. Inspect the pending warrant card showing the target quote, recipient email, amount, and requesting agent slug. Select **Approve** to mint the single-use `war_local_v1` warrant token. |
| `1:35 to 2:15` | Outgoing quote email + Buyer Deal Room (`/q/pt1....`) | Redeem the warrant to issue the quote and open the signed Buyer Deal Room (`/q/pt1....`) on Astro 5. Select **Download PDF** to verify the `%PDF-1.4` order form renders with zero internal delivery metadata exposed. |
| `2:15 to 2:45` | Buyer Deal Room, `/pipeline`, and `/governance` | Enter buyer details and select **Accept Quote**. Refresh `/pipeline` to show the deal moved atomically to the won stage with `accepted` status, then open `/governance` **Delivery & Operations Health** to show buyer-effect outbox completion and the consumed warrant (replay fails closed with `403 INVALID_WARRANT`). |
| `2:45 to 3:00` | GitHub README | Show `./deploy/single-host/up.sh` (empty workspace) and `./deploy/single-host/up.sh --seed` (demo) and point to `docs/MIGRATING.md`, `docs/SLACK-SETUP.md`, and `docs/BENCHMARKS.md`. |

## GitHub Release notes draft (`v2.7.0`)

```markdown
# Archway CRM v2.7.0

Archway CRM is an Apache-2.0, self-hosted B2B CRM for technical founders who want to own their customer data and let AI agents operate their sales pipeline under human approval.

## Highlights

- **Single PostgreSQL 18 core (`95` `FORCE ROW LEVEL SECURITY` tables, `32` migrations `0001` through `0032`).** Least-privilege `crm_app` role (`NOSUPERUSER NOBYPASSRLS`), zero runtime DDL (`O(1)` `pg_catalog`), Rust/WASM `crates/crm-kernel` Filter AST compiler (`pnpm run build` compiles `crm_kernel.wasm` automatically via `--if-missing`), and logical restore verification (`deploy/single-host/verify-restore.sql`, `scripts/test-restore-check.sh`).
- **Standalone auth, local approval warrants, and 94-tool MCP server.** First-run admin login at `/sign-in` (scrypt + AES-256-GCM `HttpOnly` sessions), `PostgresLocalActionLedger` (`crm_local_warrants`, `war_local_v1.*`), `/governance?warrant=<actionId>` approval inbox for 9 warrant-annotated high-risk MCP tools, and `shadow` / `sandbox` simulation parity (`simulated: true`).
- **100% live `/v1` OpenAPI 3.1 coverage and durable PostgreSQL REST idempotency.** `309` paths and `372` total operations (`366/366` live `/v1` operations verified automatically against Hono `app.routes`, `37,523` bytes gzipped locally). `crm_rest_idempotency_keys` provides 15-minute receipts, `512 KiB` bounded streaming capture (`x-idempotency-body-omitted: true` compact receipts above `512 KiB`), 20-second lease heartbeats, `5xx` claim release for safe retries after transient server errors (`401`, `403`, `408`, and `429` also stay uncached), `409 IDEMPOTENCY_KEY_REUSED` conflict checks, and `409 IDEMPOTENCY_REQUEST_IN_PROGRESS` on concurrent or incomplete claims.
- **Unified CSV migration and bounded filtered CSV export.** Six import sources (`generic`, `hubspot`, `salesforce`, `folk`, `attio`, `apollo`; 18 bundled sample CSVs verified), authoritative external IDs with conflict reporting, server-backed `dry_run: true` preview, and sticky `withdrawn` consent (multi-value Attio domains/emails import primary first). Bounded CSV export (`POST /v1/objects/:slug/export.csv`, up to `50,000` rows / `25 MiB`) includes RBAC scoping, field masking, formula neutralization, and exact completeness headers (`X-Export-Row-Count`, `X-Export-Truncated`, `X-Export-Limit-Rows`, `X-Export-Limit-Bytes`).
- **Operational reliability and solo-founder Delivery & Operations Health (`/governance`).** Fail-closed `503 MAILBOX_CREDENTIALS_UNAVAILABLE` on disconnected Gmail, M365, and IMAP mailboxes, M365 `@odata.nextLink` continuation deferral, Gmail reply-first history pagination, transactional `crm_buyer_effect_outbox` with `lease_id` fencing and automatic `crm-api` recovery (`crm_buyer_effect_due_orgs`), duration-aware booking availability + `btree_gist` exclusion constraint, and 1-click **Confirm sent**, **Release & retry**, and **Retry now** recovery on `/governance`.
- **Two-step BYO Apollo prospecting UI and standalone Slack guide.** Dedicated `ApolloProspectModal` (**Find prospects (Apollo)**) and REST API for zero-credit search plus credit-confirmed enrichment with your own `env:CRM_ENRICH_APOLLO_KEY`, plus complete standalone Slack App setup and fail-closed production signature verification in `docs/SLACK-SETUP.md`.

## Verification and known scope boundaries

- Verified against real PostgreSQL 18, real loopback HTTP, and real headless Chromium via `pnpm run verify:founder` (27-journey suite) and `pnpm run verify:ui:prod` (live `crm-api` + PostgreSQL 18, zero preview fallback), using deterministic local adapters for external providers.
- Live third-party account checks (real Gmail, M365, Apollo, Slack, and Resend/SES accounts) remain operator pre-deployment gates documented in `docs/OSS-RELEASE-CHECKLIST.md`.
- Single-host benchmarks in `docs/BENCHMARKS.md` measure 500-company and 5,000-company workspaces; 50,000-company / 250,000-contact / 1,000,000-activity concurrent scale tests are planned post-release work.

## Container images

Multi-arch (`linux/amd64`, `linux/arm64`) images publish to `ghcr.io/archway-ai/crm-{api,worker,app,portals}:2.7.0`.
```

## X launch thread draft

1. Archway CRM is an Apache-2.0, self-hosted B2B CRM for technical founders who want to own their customer data and let AI agents operate their sales pipeline under human approval. One PostgreSQL 18 database, zero `ee/` paywalls, no Redis or Kafka. https://github.com/Archway-AI/archway-crm
2. Data isolation lives in PostgreSQL 18: 95 tenant-scoped `FORCE ROW LEVEL SECURITY` tables across 32 migrations, least-privilege `crm_app` (`NOSUPERUSER NOBYPASSRLS`), zero runtime DDL for custom objects (`O(1)` `pg_catalog`), and a Rust/WASM query compiler (`crates/crm-kernel`).
3. AI agents connect over a default-deny 94-tool MCP server (`@archwayai/crm-mcp`). Nine warrant-annotated high-risk tools (quote sends, `closed_won` moves, merges, batch backfills, destructive pipeline edits) pause for a single-use human approval warrant in `/governance?warrant=<actionId>`.
4. Built for day-one reliability: fail-closed `503` on disconnected mailboxes, transactional `crm_buyer_effect_outbox` so transient mail or calendar outages cannot lose buyer acceptances or bookings, durable PostgreSQL REST idempotency receipts, and a `/governance` **Delivery & Operations Health** screen with 1-click recovery without raw SQL.
5. Clear scope: bring your own Gmail, M365, IMAP, Resend/SES, Apollo (`ApolloProspectModal` zero-credit search + credit-confirmed enrich, no bundled contact DB), and Slack App (`docs/SLACK-SETUP.md`). `366/366` live `/v1` OpenAPI 3.1 coverage. Start an empty workspace with `./deploy/single-host/up.sh` (or `--seed` for demo data).

## Product Hunt listing draft

> **Launch gate note:** Hold the Product Hunt launch until an operator completes a full live-provider first-10-minutes walkthrough (real sign-up, CSV import, real Gmail or M365 connect, pipeline, BYO Apollo prospect, send email, issue quote, buyer acceptance) with zero terminal intervention after install.

### Tagline

`Self-hosted Postgres CRM with approval-gated AI agents.`

### Short description (236 characters, max 260)

`Apache-2.0 self-hosted B2B CRM on PostgreSQL 18 with zero ee/ paywalls. Own your customer data, bring your own mail and enrichment providers, run Buyer Deal Rooms, and control 94 MCP agent tools with 9 warrant-gated high-risk approvals.`

### Maker first comment

Hey Product Hunt. We built Archway CRM for technical founders who want to own their customer data in PostgreSQL and let AI agents operate their sales pipeline under human approval, under a clean-room Apache-2.0 license with zero enterprise paywall folders.

Run `./deploy/single-host/up.sh` for an empty workspace (or pass `--seed` for a `b2b-core` SaaS demo). One single-host Compose stack starts PostgreSQL 18 (`95` `FORCE RLS` tables), the Hono API with Rust/WASM query compilation, the background worker, the Next.js 16 operator app, and Astro 5 Buyer Deal Rooms, with no Redis, Kafka, or Temporal required.

What ships in `v2.7.0`:

- **Human-approved AI agents via local PostgreSQL warrants.** Connect Claude Desktop, Cursor, or custom MCP clients to 94 tools with exact-name allowlists. Nine warrant-annotated high-risk tools (quote sends, `closed_won` moves, merges, bulk backfills, and destructive pipeline edits) pause until you approve a single-use `war_local_v1` warrant on `/governance?warrant=<actionId>`.
- **Sales pipeline, quotes, `%PDF-1.4` exports, Buyer Deal Rooms, and duration-aware bookings.** Issue signed buyer rooms and PDFs, protect accepted quotes and confirmed bookings against provider outages with a transactional buyer-effect outbox, and prevent double-bookings with PostgreSQL `btree_gist` exclusion constraints.
- **Practical founder operations without raw SQL.** Import from HubSpot, Salesforce, Attio, Folk, Apollo, or generic CSVs with server-backed dry-run previews and sticky opt-out consent, run bounded filtered CSV exports (up to 50,000 rows or 25 MiB) with formula neutralization, search and enrich with your own Apollo API key in `ApolloProspectModal`, and resolve uncertain sequence sends or outbox retries in 1 click on `/governance` **Delivery & Operations Health**.

Try the live preview at `https://crm.archwayai.com` or self-host from GitHub. Tell us which agent-assisted sales workflow you want to govern next.

### Ordered gallery captions

Upload the five verified images from `docs/assets/` in this order:

1. **Today workspace (`/today`).** `docs/assets/crm-today-workspace.png` (2880x1800, 117 KB) shows pending quote approvals, rotting deal SLA alerts, and prioritized follow-up tasks.
2. **B2B Sales pipeline board (`/pipeline`).** `docs/assets/crm-pipeline-board.png` (2880x1800, 92 KB) shows weighted revenue totals, stage probabilities, Stage-Gate Blueprints, and rotting SLA indicators.
3. **Ask and Act (`/ask`).** `docs/assets/crm-ask-workspace.png` (2880x1800, 126 KB) combines compiled deal tables, inline SVG charts, grounded record citations, and approval-gated action cards.
4. **Companies directory (`/directory/company`).** `docs/assets/crm-directory-companies.png` (2880x1800, 70 KB) shows spreadsheet navigation, saved views, natural-language filters, CSV import presets, and **Find prospects (Apollo)**.
5. **Interactive Buyer Deal Room (`/q/[token]`).** `docs/assets/crm-deal-room-portal.png` (1440x900, 68 KB) runs on Astro 5 with HMAC-signed tokens, live quote line items, downloadable `%PDF-1.4` quotes, and shared mutual action plans.

## Release tag checklist (held for operator approval)

Do not execute these release commands until the operator gives explicit go-ahead:

1. Confirm `main` and PR CI are green across all 7 checks (the 5 `.github/workflows/ci.yml` jobs `rust-and-wasm`, `next-app`, `workspace`, `typescript-and-postgres18`, and `standalone`, plus the 2 Vercel preview and deploy checks), and confirm both `pnpm run verify:founder` (27 journeys) and `pnpm run verify:ui:prod` (live `crm-api` + PostgreSQL 18 Chromium E2E) pass.
2. Complete the operator pre-announcement gates in `docs/OSS-RELEASE-CHECKLIST.md` (single-host restore check on `0001` through `0032` with 32-file digest `e67e9e0e5291e2df9f7c122384b9388d125a525f2b2c3d58304c5341b8a98173`, plus authorized live Gmail, M365, Apollo, Slack, and Resend/SES checks).
3. Confirm `CHANGELOG.md` has an accurate dated release section aligned with all merged PRs.
4. Cut the annotated release tag:
   ```sh
   git tag -a v2.7.0 -m "Archway CRM v2.7.0"
   git push origin v2.7.0
   ```
5. Wait for `.github/workflows/release-images.yml` to publish multi-arch (`linux/amd64`, `linux/arm64`) images to `ghcr.io/archway-ai/crm-{api,worker,app,portals}` tagged `2.7.0`, `2.7`, `2`, and `latest`.
6. Publish the GitHub Release for `v2.7.0`, then post Show HN and the X thread (and Product Hunt once live-provider first-10-minutes walkthrough passes) with the 3-minute demo recording, the five gallery screenshots, and links to `docs/MIGRATING.md`, `docs/SLACK-SETUP.md`, and `docs/BENCHMARKS.md`.
