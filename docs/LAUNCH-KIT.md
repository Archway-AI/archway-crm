# Open-source launch kit (Show HN, GitHub Release, X, and Product Hunt)

This document holds ready-to-publish copy, verified measurements, the 3-minute flagship demo script, gallery captions, and the release-tag checklist for Archway CRM `v2.7.0`. Public tagging and external posts remain held until operator sign-off.

## Core positioning

Archway CRM is an open-source, self-hosted Postgres CRM for technical founders and their AI agents. Own your customer data in PostgreSQL, manage prospects, deals, and quotes, and give agents scoped access to your sales pipeline with human approval before consequential actions run.

- **Own your data.** PostgreSQL 18 (`96` `FORCE ROW LEVEL SECURITY` tables across `33` migrations), lossless CSV and paginated NDJSON exports, permissive Apache-2.0 license, zero `ee/` paywalls.
- **Run your sales process.** Contacts, companies, deals, custom objects, tasks, mailbox sync, quotes with downloadable PDFs, and Astro 5 Buyer Deal Rooms.
- **Control your agents.** `94` MCP `2025-06-18` tools (`9` warrant-annotated high-risk tools paused behind single-use approval warrants), cross-process PostgreSQL hourly mutation budgets, `/governance?warrant=<actionId>` approval inbox, unified `DeliveryStatus` (`simulated` vs `provider_accepted`) parity, and audit history.
- **Bring your providers.** Connect your own Gmail, Microsoft 365, IMAP/SMTP, Resend, AWS SES, Apollo, Slack, and AI models behind `$secretRef` pointers or AES-256-GCM sealed OAuth bindings without a bundled contact database.

## Show HN title

Primary title (77 characters, under the 80-character limit):

`Show HN: Archway CRM - Self-hosted Postgres CRM with approval-gated AI agents`

Alternative titles:

1. `Show HN: Archway CRM - Apache-2.0 self-hosted Postgres 18 CRM with MCP warrants` (79 chars)
2. `Show HN: Self-hosted Postgres 18 B2B CRM with approval-gated AI agents` (70 chars)

## Show HN first comment (engineering walkthrough)

Hi HN. I built Archway CRM as an open-source, self-hosted Postgres CRM for technical founders and their AI agents. Own your customer data in PostgreSQL, manage prospects, deals, and quotes, and give agents scoped access to your sales pipeline with human approval before consequential actions run.

The stack is Apache-2.0 with zero `ee/` paywalls and runs on a single PostgreSQL 18 database with no Redis, Kafka, or Temporal required. Run `./deploy/single-host/up.sh` for an empty workspace (active 6-stage `sales` pipeline, zero demo records, outbound sequences disabled by default), or pass `--seed` for the `b2b-core` SaaS demo workspace (`Acme Cloud Systems`). Production HTTPS origins, Gmail and Microsoft 365 OAuth setup, Slack setup, backups, and restore verification live in `deploy/DEPLOY.md`, `docs/MAILBOX-OAUTH-SETUP.md`, and `docs/SLACK-SETUP.md`.

What makes the architecture different:

1. **Single PostgreSQL 18 core with `FORCE ROW LEVEL SECURITY` (`96` tenant tables across `33` migrations).** The API and worker connect as least-privilege `crm_app` (`NOSUPERUSER NOBYPASSRLS`) and refuse to boot under a superuser or `BYPASSRLS` role. Tenant policies wrap `public.archway_org_id()` in a scalar subquery so PostgreSQL 18 hoists tenant lookup into a per-statement `InitPlan`. Custom objects store JSONB alongside a typed `crm_field_index` side-index, so adding custom objects and fields never runs runtime DDL and `pg_catalog` stays `O(1)`.
2. **Rust and WebAssembly query compiler (`crates/crm-kernel`).** Record-view filters, natural-language queries, custom-object sorts, and MCP record queries compile inside `crm_kernel.wasm` to parameterized SQL with canonical `NULLS LAST` keyset cursors (`20.66 us` avg on Apple M3). `pnpm run build` compiles the WebAssembly binary automatically via `--if-missing` using local `cargo` or Docker.
3. **Default-deny MCP `2025-06-18` server with single-use approval warrants and PostgreSQL mutation budgets.** Scoped agent keys (`acrm_ag.<org>.<hex>`) start with zero tools until exact names are listed in `allowed_tools`, and agent writes route through `/v1/mcp` (or `archway-crm mcp-stdio`). Nine warrant-annotated high-risk tools (such as `crm_issue_quote`, `crm_advance_deal_stage` to `closed_won`, `crm_propose_merge`, batch backfills, and destructive pipeline edits) pause until a human approves a single-use, target-bound warrant (`war_v1` or local PostgreSQL `war_local_v1`) in `/governance?warrant=<actionId>`. Hourly agent mutation budgets live in PostgreSQL (`crm_agent_mutation_budgets`) so limits hold across API instances and restarts.
4. **Migration integrity, delivery safety, and operator recovery without raw SQL.**
   - **CSV migration and export:** Unified normalization covers 6 sources (`generic`, `hubspot`, `salesforce`, `folk`, `attio`, `apollo`) with server-backed `dry_run: true` previews, raw column tuple consent resolution across header punctuation collisions so `withdrawn` opt-outs are never lost, unkeyed duplicate deal preservation, secondary association persistence in `crm_record_links`, exact integer minor units (`*_cents`) for lossless CSV round-tripping, and keyset-paginated NDJSON snapshot exports with explicit completeness headers (caveat: multi-value Attio domain and email cells import the primary value first).
   - **Mailbox sync, calendar booking, and delivery parity:** Disconnected mailboxes fail closed with `503`. Multi-tick Gmail reconciliation persists `nextPageToken` across ticks and holds outreach until recovery finishes, Microsoft 365 isolates `@odata.nextLink` continuation pages, and worker sweeps fail closed with a 15-minute default sync freshness window. External calendar availability checks HTTP 200 per-calendar error arrays, returns `503` if a connected calendar is revoked or unreachable, and uses retry-idempotent event creation on Google Calendar and Microsoft 365. Quote emails, `compose-email`, inbox replies, and approved agent replies share one `DeliveryStatus` model (`simulated` vs `provider_accepted`) and route replies through the selected mailbox adapter.
   - **Outbox recovery and non-reclaimable idempotency:** Quote acceptances and confirmed bookings enqueue into `crm_buyer_effect_outbox` inside the database transaction so transient provider outages do not lose accepted deals or bookings, and `/governance` **Delivery & Operations Health** gives 1-click recovery for uncertain sequence dispatches and outbox retries. REST `Idempotency-Key` writes that commit without persisting their receipt transition to non-reclaimable `receipt_uncertain` (`409 IDEMPOTENCY_RECEIPT_UNCERTAIN`) instead of re-executing after timeout.
   - **Clear scope boundaries:** Bring your own Gmail, Microsoft 365, Resend/SES, Slack, and Apollo credentials (two-step zero-credit search plus credit-confirmed enrich, no bundled contact database or dialer). Bulk marketing campaigns, DAG workflow engines, B2C CDPs, and ticket SLA helpdesks stay out of scope.
5. **Measured single-host performance and transparent verification scope.** Over real loopback HTTP and PostgreSQL 18.7 (`FORCE RLS`) across 5 isolated trials (`SELECT 1` p50 `3.69 ms` over a LAN SSH tunnel), `POST /v1/objects/company/query` (`LIMIT 50`) ran at `7.21 ms` p50 at 500 companies and `9.05 ms` p50 at 5,000 companies; `GET /v1/pipelines/board` ran at `9.84 ms` p50 (60 deals) and `30.25 ms` p50 (600 deals). Automated checks run 33 live PostgreSQL 18 journeys (`pnpm run verify:founder`, including real `pg_dump` to fresh-database restore in Journey 26), mandatory headless Chromium E2E across both the Next.js operator app and Astro buyer portals (`CRM_REQUIRE_BROWSER=1 pnpm run verify:ui:prod`), and `pnpm run verify:release` with deterministic local adapters for external providers; live Gmail, Microsoft 365, Apollo, Slack, and Resend/SES account checks remain explicit operator gates in `docs/OSS-RELEASE-CHECKLIST.md`.

Try it locally (`./deploy/single-host/up.sh` or `./deploy/single-host/up.sh --seed`) or inspect the live preview at `https://crm.archwayai.com`. Happy to answer questions about the Rust/WASM query compiler, PostgreSQL 18 `FORCE RLS`, the buyer-effect outbox, or approval-gated MCP agents.

## 3-minute flagship launch demo script

Record at 2880x1800 or 1920x1080 with clean browser tabs and a terminal showing the MCP client. This walkthrough demonstrates one connected founder story: import real CRM data with reconciliation, create a deal, let an agent propose a quote, approve the action as a human, deliver the quote to a buyer who accepts it, and inspect the updated record and audit trail.

| Timestamp | Screen | Action and narration |
| --- | --- | --- |
| `0:00 to 0:25` | Terminal + `/today` | Show the running single-host stack (`postgres`, `crm-api`, `crm-worker`, `crm-app`, `crm-portals`) and open `/today` and `/pipeline`. State the positioning: open-source, self-hosted Postgres CRM for technical founders and their AI agents. |
| `0:25 to 1:00` | Cursor or Claude Desktop (MCP) + `/pipeline` | Ask the scoped agent to inspect an active deal in `Negotiation` and issue a quote. The agent calls `crm_issue_quote` over `/v1/mcp`. Show the response pausing at `governed: "pending_approval"` with `actionId: "act_local_..."` and deep link `/governance?warrant=act_local_...`. |
| `1:00 to 1:35` | `/governance?warrant=act_local_...` | Open the deep link in the operator browser. Inspect the pending warrant card showing the target quote, recipient email, amount, and requesting agent slug. Select **Approve** to mint the single-use `war_local_v1` warrant token. |
| `1:35 to 2:15` | Outgoing quote email + Buyer Deal Room (`/q/pt1....`) | Redeem the warrant to issue the quote and open the signed Buyer Deal Room (`/q/pt1....`) on Astro 5. Select **Download PDF** to verify the quote PDF renders cleanly on desktop and mobile with zero internal delivery metadata exposed. |
| `2:15 to 2:45` | Buyer Deal Room, `/pipeline`, and `/governance` | Enter buyer details and select **Accept Quote**. Refresh `/pipeline` to show the deal moved atomically to the won stage with `accepted` status, then open `/governance` **Delivery & Operations Health** to show buyer-effect outbox completion and the consumed warrant (replay fails closed with `403 INVALID_WARRANT`). |
| `2:45 to 3:00` | GitHub README | Show `./deploy/single-host/up.sh` (empty workspace) and `./deploy/single-host/up.sh --seed` (demo) and point to `docs/MIGRATING.md`, `docs/MAILBOX-OAUTH-SETUP.md`, `docs/SLACK-SETUP.md`, and `docs/BENCHMARKS.md`. |

## GitHub Release notes draft (`v2.7.0`)

```markdown
# Archway CRM v2.7.0

Archway CRM is an open-source, self-hosted Postgres CRM for technical founders and their AI agents. Own your customer data in PostgreSQL, manage prospects, deals, and quotes, and give agents scoped access to your sales pipeline with human approval before consequential actions run.

## Highlights

- **Single PostgreSQL 18 core (`96` `FORCE ROW LEVEL SECURITY` tables, `33` migrations `0001` through `0033`).** Least-privilege `crm_app` role (`NOSUPERUSER NOBYPASSRLS`), zero runtime DDL (`O(1)` `pg_catalog`), Rust/WASM `crates/crm-kernel` Filter AST compiler (`pnpm run build` compiles `crm_kernel.wasm` automatically via `--if-missing`), and logical restore verification (`deploy/single-host/verify-restore.sql`, `scripts/test-restore-check.sh`).
- **MCP `2025-06-18`, standalone local warrants, and PostgreSQL agent budgets.** First-run admin login at `/sign-in` (scrypt + AES-256-GCM `HttpOnly` sessions), `PostgresLocalActionLedger` (`crm_local_warrants`, `war_local_v1.*`), `/governance?warrant=<actionId>` approval inbox for 9 warrant-annotated high-risk MCP tools across 94 total tools, full MCP `2025-06-18` `initialize` / `notifications/initialized` / `ping` support (with silent `mcp-stdio` notifications), and cross-process PostgreSQL hourly mutation budgets (`crm_agent_mutation_budgets`).
- **100% live `/v1` OpenAPI 3.1 coverage and non-reclaimable REST idempotency.** `309` paths, `372` total operations (`366/366` live `/v1` operations verified automatically against Hono `app.routes`), and `235` component schemas. `crm_rest_idempotency_keys` provides 15-minute receipts, `512 KiB` bounded streaming capture (`x-idempotency-body-omitted: true` compact receipts above `512 KiB`), 20-second lease heartbeats, non-reclaimable `receipt_uncertain` protection (`409 IDEMPOTENCY_RECEIPT_UNCERTAIN` past stale timeout when a committed write cannot persist its receipt), `5xx` claim release (`401`, `403`, `408`, and `429` also stay uncached), `409 IDEMPOTENCY_KEY_REUSED`, and `409 IDEMPOTENCY_REQUEST_IN_PROGRESS`.
- **Lossless CSV migration, bounded CSV export, and paginated NDJSON snapshots.** Six import sources (`generic`, `hubspot`, `salesforce`, `folk`, `attio`, `apollo`; 18 bundled sample CSVs verified), authoritative external IDs with conflict reporting, server-backed `dry_run: true` previews, raw column tuple consent resolution across header punctuation collisions so `withdrawn` consent is never lost, unkeyed duplicate deal preservation, secondary company and person association persistence in `crm_record_links`, and exact integer minor units (`*_cents`) on bounded CSV exports (`POST /v1/objects/:slug/export.csv`, up to `50,000` rows / `25 MiB` with `X-Export-*` completeness headers). NDJSON snapshot export (`GET /v1/analytics/snapshots/export.ndjson`) supports keyset cursor pagination with explicit `X-Export-*` completeness headers. Multi-value Attio domains and emails import the primary value first.
- **Fail-closed mailbox sync, verified calendar bookings, canonical hosted URLs, and unified `DeliveryStatus` parity.** Multi-tick bounded Gmail reconciliation persisting `nextPageToken` across ticks, M365 `@odata.nextLink` continuation deferral, fail-closed worker sweeps with a 15-minute default sync freshness window (`CRM_MAILBOX_MAX_SYNC_AGE_MS`), HTTP 200 per-calendar error detection and revoked-calendar `503 CALENDAR_AVAILABILITY_UNAVAILABLE` guard, retry-idempotent Google Calendar and Microsoft 365 event creation, transactional `crm_buyer_effect_outbox` with `lease_id` fencing and automatic `crm-api` recovery (`crm_buyer_effect_due_orgs`), canonical `CRM_PUBLIC_BASE_URL` / `CRM_APP_URL` / `CRM_PORTALS_URL` startup non-loopback preflight across all 7 customer and provider URL categories, unified `DeliveryStatus` (`simulated` vs `provider_accepted`) across quote issuance, `compose-email`, inbox replies, and approved agent replies routing through the selected `mailbox_id`, and 1-click **Delivery & Operations Health** recovery on `/governance`.
- **Setup guides and two-step BYO Apollo prospecting.** Step-by-step Google Cloud Console and Microsoft Entra ID OAuth guide (`docs/MAILBOX-OAUTH-SETUP.md`), standalone Slack App guide (`docs/SLACK-SETUP.md`), Python SDK quickstart aligned to `Acme Cloud Systems` (`packages/sdk-python/README.md`), and `ApolloProspectModal` for zero-credit search plus explicit credit-confirmed enrichment with your own `env:CRM_ENRICH_APOLLO_KEY`.

## Verification and known scope boundaries

- Verified against real PostgreSQL 18, real loopback HTTP, and real headless Chromium via `pnpm run verify:founder` (33-journey suite including real `pg_dump` to fresh-database restore in Journey 26), `CRM_REQUIRE_BROWSER=1 pnpm run verify:ui:prod` (Next.js operator app + Astro buyer portals against live `crm-api` and PostgreSQL 18, zero preview fallback), and `pnpm run verify:release`, using deterministic local adapters for external providers.
- Live third-party account checks (real Gmail, Microsoft 365, Apollo, Slack, and Resend/SES accounts) remain operator pre-deployment gates documented in `docs/OSS-RELEASE-CHECKLIST.md`.
- Single-host benchmarks in `docs/BENCHMARKS.md` measure 500-company and 5,000-company workspaces; 50,000-company / 250,000-contact / 1,000,000-activity concurrent scale tests are planned post-release work.

## Container images

Multi-arch (`linux/amd64`, `linux/arm64`) images publish to `ghcr.io/archway-ai/crm-{api,worker,app,portals}:2.7.0`.
```

## X launch thread draft

1. Archway CRM is an open-source, self-hosted Postgres CRM for technical founders and their AI agents. Own your customer data in PostgreSQL, manage prospects, deals, and quotes, and approve consequential agent actions before they run. Apache-2.0, zero `ee/` paywalls, no Redis or Kafka. https://github.com/Archway-AI/archway-crm
2. Data isolation lives in PostgreSQL 18: 98 tenant-scoped `FORCE ROW LEVEL SECURITY` tables across 34 migrations, least-privilege `crm_app` (`NOSUPERUSER NOBYPASSRLS`), zero runtime DDL for custom objects (`O(1)` `pg_catalog`), and a Rust/WASM query compiler (`crates/crm-kernel`).
3. AI agents connect over a default-deny 94-tool MCP `2025-06-18` server (`@archwayai/crm-mcp`) with cross-process PostgreSQL hourly mutation budgets. Nine warrant-annotated high-risk tools (quote sends, `closed_won` moves, merges, batch backfills, destructive pipeline edits) pause for a single-use human approval warrant in `/governance?warrant=<actionId>`.
4. Built for operational trust: multi-tick Gmail `nextPageToken` reconciliation, fail-closed worker sweeps with a 15-minute freshness window, verified calendar availability (`503` on revoked calendars, retry-idempotent event writes), transactional `crm_buyer_effect_outbox`, non-reclaimable `receipt_uncertain` REST idempotency, unified `DeliveryStatus` parity, and 1-click `/governance` **Delivery & Operations Health** recovery.
5. Clear scope: bring your own Gmail, Microsoft 365 (`docs/MAILBOX-OAUTH-SETUP.md`), IMAP, Resend/SES, Apollo (`ApolloProspectModal`, no bundled contact DB), and Slack App (`docs/SLACK-SETUP.md`). `366/366` live `/v1` OpenAPI 3.1 coverage and 33 live PG18 journeys. Start an empty workspace with `./deploy/single-host/up.sh` (or `--seed` for demo data).

## Product Hunt listing draft

> **Launch gate note:** Hold the Product Hunt launch until an operator completes a full live-provider first-10-minutes walkthrough (real sign-up, CSV import, real Gmail or M365 connect, pipeline, BYO Apollo prospect, send email, issue quote, buyer acceptance) with zero terminal intervention after install.

### Tagline

`Self-hosted Postgres CRM with approval-gated AI agents.`

### Short description (234 characters, max 260)

`Open-source, self-hosted Postgres CRM for technical founders and their AI agents. Own your customer data, bring your own mail and enrichment providers, run Buyer Deal Rooms, and approve consequential agent actions before they execute.`

### Maker first comment

Hey Product Hunt. We built Archway CRM as an open-source, self-hosted Postgres CRM for technical founders and their AI agents. Own your customer data in PostgreSQL, manage prospects, deals, and quotes, and give agents scoped access to your sales pipeline with human approval before consequential actions run.

Run `./deploy/single-host/up.sh` for an empty workspace (or pass `--seed` for a `b2b-core` SaaS demo). One single-host Compose stack starts PostgreSQL 18 (`98` `FORCE RLS` tables), the Hono API with Rust/WASM query compilation, the background worker, the Next.js 16 operator app, and Astro 5 Buyer Deal Rooms, with no Redis, Kafka, or Temporal required.

What ships in `v2.7.0`:

- **Human-approved AI agents via local PostgreSQL warrants.** Connect Claude Desktop, Cursor, or custom MCP `2025-06-18` clients to 94 tools with exact-name allowlists and cross-process PostgreSQL hourly mutation budgets. Nine warrant-annotated high-risk tools (quote sends, `closed_won` moves, merges, bulk backfills, and destructive pipeline edits) pause until you approve a single-use `war_local_v1` warrant on `/governance?warrant=<actionId>`.
- **Sales pipeline, quotes, downloadable PDFs, Buyer Deal Rooms, and verified calendar bookings.** Issue signed buyer rooms and PDFs, verify real Google Calendar or Microsoft 365 availability before confirming bookings, protect accepted quotes and confirmed bookings against provider outages with a transactional outbox, and prevent double-bookings with PostgreSQL `btree_gist` exclusion constraints.
- **Practical founder operations without raw SQL.** Import from HubSpot, Salesforce, Attio, Folk, Apollo, or generic CSVs with server-backed dry-run previews, lossless integer-cents round-tripping, secondary association links, and sticky opt-out consent, search and enrich with your own Apollo API key in `ApolloProspectModal`, connect Gmail or Microsoft 365 via `docs/MAILBOX-OAUTH-SETUP.md`, and resolve uncertain sequence sends or outbox retries in 1 click on `/governance` **Delivery & Operations Health**.

Try the live preview at `https://crm.archwayai.com` or self-host from GitHub. Tell us which agent-assisted sales workflow you want to govern next.

### Ordered gallery captions

Upload the five verified images from `docs/assets/` in this order:

1. **Today workspace (`/today`).** `docs/assets/crm-today-workspace.png` (2880x1800, 117 KB) shows pending quote approvals, rotting deal SLA alerts, and prioritized follow-up tasks.
2. **B2B Sales pipeline board (`/pipeline`).** `docs/assets/crm-pipeline-board.png` (2880x1800, 92 KB) shows weighted revenue totals, stage probabilities, Stage-Gate Blueprints, and rotting SLA indicators.
3. **Ask and Act (`/ask`).** `docs/assets/crm-ask-workspace.png` (2880x1800, 126 KB) combines compiled deal tables, inline SVG charts, grounded record citations, and approval-gated action cards.
4. **Companies directory (`/directory/company`).** `docs/assets/crm-directory-companies.png` (2880x1800, 70 KB) shows spreadsheet navigation, saved views, natural-language filters, CSV import presets, and **Find prospects (Apollo)**.
5. **Interactive Buyer Deal Room (`/q/[token]`).** `docs/assets/crm-deal-room-portal.png` (1440x900, 68 KB) runs on Astro 5 with HMAC-signed tokens, live quote line items, downloadable PDF quotes, and shared mutual action plans.

## Release tag checklist (held for operator approval)

Do not execute these release commands until the operator gives explicit go-ahead:

1. Confirm `main` and PR CI are green across all 7 checks (the 5 `.github/workflows/ci.yml` jobs `rust-and-wasm`, `next-app`, `workspace`, `typescript-and-postgres18`, and `standalone`, plus the 2 Vercel preview and deploy checks), and confirm `pnpm run verify:founder` (33 journeys including real `pg_dump`/restore in Journey 26), `CRM_REQUIRE_BROWSER=1 pnpm run verify:ui:prod` (Next.js operator app + Astro buyer portals), and `pnpm run verify:release` pass.
2. Complete the operator pre-announcement gates in `docs/OSS-RELEASE-CHECKLIST.md` (single-host restore check on `0001` through `0034` with 34-file digest `91f2dfe93a707284588fc38c896e90560eea51b70ae2639bd17ad295781ac059`, plus authorized live Gmail, Microsoft 365, Apollo, Slack, and Resend/SES checks).
3. Confirm `CHANGELOG.md` has an accurate dated release section aligned with all merged PRs.
4. Cut the annotated release tag:
   ```sh
   git tag -a v2.7.0 -m "Archway CRM v2.7.0"
   git push origin v2.7.0
   ```
5. Wait for `.github/workflows/release-images.yml` to publish multi-arch (`linux/amd64`, `linux/arm64`) images to `ghcr.io/archway-ai/crm-{api,worker,app,portals}` tagged `2.7.0`, `2.7`, `2`, and `latest`.
6. Publish the GitHub Release for `v2.7.0`, then post Show HN and the X thread (and Product Hunt once live-provider first-10-minutes walkthrough passes) with the 3-minute demo recording, the five gallery screenshots, and links to `docs/MIGRATING.md`, `docs/MAILBOX-OAUTH-SETUP.md`, `docs/SLACK-SETUP.md`, and `docs/BENCHMARKS.md`.
