# Open-source launch kit (Show HN, GitHub Release, X, and Product Hunt)

This document holds ready-to-publish copy, verified measurements, the 3-minute flagship demo script, gallery captions, and the release-tag checklist for Archway CRM `v2.7.0`. Public tagging and external posts remain held until operator sign-off.

## Core positioning

Archway CRM is an open-source, self-hosted sales CRM for technical founders who want to own their customer data and safely delegate work to AI agents.

- **Own your data.** Single PostgreSQL 18 database with `112` tenant-scoped `FORCE ROW LEVEL SECURITY` tables across `43` forward-only migrations, zero runtime DDL, Apache-2.0 license, zero `ee/` paywalls, and no Redis, Kafka, or Temporal requirement.
- **Run your sales process.** Contacts, companies, deals with per-stage keyset pagination, canonical stage-derived forecasting, and ISO-4217 minor-unit money, Migration v2 with historical activities and consent-preserving rollback, curated lists with typed per-list custom attributes, reversible record merges with 1-click undo, canonical effective-dated subscriptions with multi-currency cohort NDR/GRR, provider-threaded email with historical backfill and reply-routing self-tests, quotes with Latin/WinAnsi PDFs alongside UTF-8 HTML buyer rooms, duration-aware calendar bookings, and Astro 5 Buyer Deal Rooms.
- **Control your agents.** Default-deny `104`-tool MCP `2025-06-18` server (`48` read-only, `56` read-write, `11` warrant-annotated) with Zod-derived schemas, keyset cursor pagination on `crm_query_records`, `archway-crm mcp-config`, server-enforced human approval proposals for agent-originated cadences (`/governance?proposal=<id>`), cross-process PostgreSQL hourly mutation budgets, and single-use local or Action Ledger warrants (`/governance?warrant=<actionId>`).
- **Bring your providers.** Connect your own Gmail, Microsoft 365 (`Mail.ReadWrite` plus `Mail.Send`), IMAP/SMTP, Resend, AWS SES, BYO Apollo prospect discovery and enrichment, Slack, and AI models behind `$secretRef` pointers or AES-256-GCM sealed OAuth bindings without bundling a proprietary contact database. Archway exposes its own REST, OpenAPI 3.1 (`339` paths, `400` `/v1` operations, typed response envelopes across `384` `/v1` JSON success operations with `707` schemas and an `85`-operation live PostgreSQL 18.7 runtime conformance suite tracked in the conformance manifest and executed in CI/release runs), MCP, and `342` TypeScript and Python client methods with tested route parity and `61` documented excluded public, webhook, auth, and SSE routes rather than drop-in vendor API shims.

## Show HN title

Primary title (78 characters, under the 80-character limit):

`Show HN: Archway CRM, a self-hosted Postgres CRM with approval-gated AI agents`

Alternative titles:

1. `Show HN: Archway CRM, an Apache-2.0 self-hosted Postgres CRM with MCP warrants` (78 chars)
2. `Show HN: Self-hosted Postgres 18 B2B CRM with approval-gated AI agents` (70 chars)

## Show HN first comment (engineering walkthrough)

Hi HN. I built Archway CRM as an open-source, self-hosted sales CRM for technical founders who want to own their customer data and safely delegate work to AI agents.

The stack is Apache-2.0 with zero `ee/` paywalls and runs on PostgreSQL 18 alone with no Redis, Kafka, or Temporal required. Run `./deploy/single-host/up.sh` for an empty workspace (active 6-stage `sales` pipeline, zero demo records, sandbox mail, outbound sequences disabled by default), or pass `--seed` for the `b2b-core` SaaS demo workspace (`Acme Cloud Systems`). Architecture, setup, four-type compatibility matrix, and candid limitations live in `docs/ARCHITECTURE.md`, `deploy/DEPLOY.md`, `docs/MAILBOX-OAUTH-SETUP.md`, `docs/SLACK-SETUP.md`, `docs/COMPATIBILITY.md`, and `docs/KNOWN-LIMITATIONS.md`.

What makes the architecture different:

1. **Single PostgreSQL 18 core with `FORCE ROW LEVEL SECURITY`.** The API and worker connect as least-privilege `crm_app` (`NOSUPERUSER NOBYPASSRLS`) across `112` `FORCE RLS` tables (`43` forward-only migrations) and refuse to boot under a superuser or `BYPASSRLS` role. Tenant policies wrap `public.archway_org_id()` in a scalar subquery so PostgreSQL 18 hoists tenant lookup into a per-statement `InitPlan`, and migration `0041` unlocks GIN full-text and trigram `BitmapOr` hybrid search under `FORCE RLS` (`8.73 ms` p50 across 500,000 activities). Custom objects store JSONB alongside a typed `crm_field_index` side-index, keeping `pg_catalog` constant size (`O(1)`).
2. **Rust and WebAssembly query compiler (`crates/crm-kernel`).** Record-view filters, natural-language queries, custom-object sorts, and MCP record queries compile inside `crm_kernel.wasm` to parameterized SQL with canonical `NULLS LAST` keyset cursors (`20.66 us` avg on Apple M3). `pnpm run build` compiles the WebAssembly binary automatically via `--if-missing` using local `cargo`, Docker, or opt-in SHA-256-verified `CRM_WASM_PREBUILT=1`.
3. **Default-deny MCP `2025-06-18` server with single-use warrants and server-enforced cadence governance.** Scoped agent keys (`acrm_ag.<org>.<hex>`, minted via `POST /v1/agents/principals` or `/governance`) start with zero tools until exact names are listed in `allowed_tools`. All `104` tool schemas (`48` read-only, `56` read-write) generate directly from runtime Zod validators (`packages/mcp/src/schema.ts`), and `crm_query_records` supports keyset cursor pagination. Eleven warrant-annotated high-risk tools (including `crm_issue_quote`, `crm_advance_deal_stage` to `closed_won`, `crm_create_subscription`, `crm_propose_merge`, `crm_undo_record_merge`, batch backfills, and destructive pipeline edits) pause for a single-use, target-bound human warrant (`war_local_v1` or `war_v1`) at `/governance?warrant=<actionId>`. Agent-originated cadence enrollments persist `origin_actor_type = 'agent'` and force `requires_approval = true` server-side, queuing system-only `cadence_send` proposals to `/governance?proposal=<id>` that block agent self-approval (`403 AGENT_APPROVAL_FORBIDDEN`) and require a single-use `crm.cadence.send` warrant before dispatch.
4. **Data integrity and operational safety across migrations, subscriptions, mail, and retries.**
   - **Migration v2, per-list attributes, reversible merges, and canonical ISO-4217 money.** Chunked multi-entity Migration v2 (`POST /v1/migrations/jobs`, Migration Studio UI, `archway-crm import`) imports companies, contacts, deals, historical activities (up to `1,048,576` chars with explicit `content_exceeds_limit` quarantine and 5-tier activity/task classification), tasks, and native Attio lists (`Entry ID`, `Record ID`, `Name`, `Email addresses`, `Status` with entry attribute updates and rollback), quarantines invalid timestamps, deduplicates unkeyed activities, exports `plan_sha256`-bound pre-commit, partial, and post-commit reconciliation JSON and CSV, guards regressions with the tracked anonymized `fixtures/` corpus, and rolls back jobs while preserving `crm_email_suppressions` and `withdrawn` consent. Curated lists support typed per-list custom attributes, and reversible record merges (`crm_record_merge_snapshots`) immediately recompute company ARR, repoint non-duplicate active cadences while pausing duplicates on person merge, and restore cleanly on 1-click undo.
   - **Canonical subscriptions, exact cohort NDR/GRR, and buyer deal rooms.** Effective-dated `crm_subscriptions` and `crm_subscription_revisions` compute exact telescoping ARR movement waterfalls and separated multi-currency cohort NDR/GRR (`GET /v1/analytics/saas-metrics`), auto-materialize on recurring quote acceptance (keeping one-time fees separate from ARR), and redact `arpa_cents` when `company.arr_cents` is hidden by RBAC. Draft and pending-approval quotes render read-only previews in `/q/<token>` (`409 QUOTE_NOT_ISSUED` on signing), and downloads render multi-page Latin/WinAnsi PDFs (`X-Quote-PDF-Charset`, `X-Quote-PDF-Unsupported-Glyphs`) alongside full UTF-8 HTML buyer rooms.
   - **Historical mailbox backfill, Gmail `attachmentId` retrieval, reply-routing self-tests, and per-path delivery safety.** Gmail and Microsoft 365 support `30`- to `730`-day historical backfill (`pause`, `resume`, `cancel`, mid-page `pending_message_ids` checkpointing under a `2,000 ms` tick budget, `429` backoff, `DRAFT` exclusion), Gmail `full_content` `attachmentId` body fetching with failed-fetch opt-out review holds, deal relationship scoring, and hashed-only loopback reply-routing probes (`POST /v1/mailboxes/:id/verify-reply-routing`). Outbound delivery guards match each path. Compose emails and public form auto-replies use durable `crm_outbound_mail_intents` with provider-switch and 24-hour TTL guards. Cadences use dispatch claims and atomic mailbox daily caps. Quotes use `crm_quotes` attempt receipts with warrant-retry key reuse and 24-hour TTL guards. Buyer confirmations use `crm_buyer_effect_outbox` receipts with provider-switch and 24-hour TTL guards. Uncertain items surface in `/v1/ops/delivery-health` for admin `confirm-sent` or `release-for-retry` on `/governance`.
   - **Clear scope boundaries and tested SDK route parity.** Bring your own Gmail, Microsoft 365, Resend/SES, Slack, and Apollo credentials (`env:CRM_ENRICH_APOLLO_KEY`, no bundled contact DB or dialer). Archway exposes its own REST, OpenAPI 3.1 (`339` paths, `406` ops, `400` `/v1` ops, typed response envelopes across `384` `/v1` JSON success operations with `707` schemas and an `85`-operation live PostgreSQL 18.7 runtime conformance suite tracked in the conformance manifest and executed in CI/release runs), `104`-tool MCP, and `342` TypeScript and Python client methods with tested route parity and `61` documented excluded public, webhook, auth, and SSE routes rather than vendor API shims. Bulk campaigns, DAG workflow engines, B2C CDPs, and ticket SLA helpdesks stay in separate repositories.
5. **Measured 500k-activity PG 18.7 performance and transparent verification scope.** On single-host native PostgreSQL 18.7 with warm buffers and selective (`0.01%`) queries (`5,000` companies, `25,000` people, `5,000` deals, `500,000` activities, `docs/BENCHMARKS.md`), `POST /v1/search/hybrid` runs in `8.73 ms` p50 (`69.51x` faster than paired `606.81 ms` on `0001..0038` with fixed application code, and `206.5x` faster than the prior `1,802.49 ms` historical baseline via migration `0041` GIN `BitmapOr`), `GET /v1/today` runs in `10.34 ms` p50, `POST /v1/objects/person/query` runs in `1.99 ms` p50, `GET /v1/analytics/renewals` runs in `5.52 ms` p50, paginated 5k-deal Kanban runs in `17.76 ms` p50, deep page-20 cursors run in `2.18 ms` p50, and 500k-activity Record 360 runs in `3.69 ms` p50. Automated CI runs the `78`-journey live PostgreSQL 18.7 founder suite (`pnpm run verify:founder`), `16` production-backed headless Chromium flows via Apache-2.0 `playwright-core` (`CRM_REQUIRE_BROWSER=1 pnpm run verify:ui:prod`), the `85`-operation live-PG OpenAPI runtime conformance suite (`apps/api/test/openapi-runtime-conformance-live-pg.test.mjs`), `pnpm run evidence:check` plus `[doc-evidence-parity]`, and `pnpm run verify:release` (`7` fail-closed gates). Single-host Docker Compose passed build, empty install, `pg_dump`, `psql` restore (`CRM_RESTORE_READY`, `103` `FORCE RLS` tables, `104` public tables, `38` migrations), and `crm_app` privilege smoke on native `linux/arm64` and Rosetta 2 OCI `linux/amd64` at commit `7cf01de` (`2027-01-01`). Archway CRM `v2.7.0` stays in Release Candidate / Developer Preview while two external operator gates remain open in `docs/OSS-RELEASE-CHECKLIST.md`, covering live third-party provider accounts and a native non-Rosetta `x86_64` Linux host Docker check through migration `0043`.

Try it locally (`./deploy/single-host/up.sh` or `./deploy/single-host/up.sh --seed`) or inspect the live preview at `https://crm.archwayai.com`. Happy to answer questions about the Rust/WASM query compiler, PostgreSQL 18 `FORCE RLS`, provider-aware delivery safety, or approval-gated MCP agents.

## 3-minute flagship launch demo scripts

Record at 2880x1800 or 1920x1080 with clean browser tabs and a terminal showing the MCP client. Use **Script A** when recording against the default zero-credential `CRM_MAIL_PROVIDER=sandbox` stack, or **Script B** when demonstrating live quote issuance and buyer acceptance. Do not mix sandbox mode with buyer acceptance, because sandbox delivery leaves quotes in `pending_approval` and returns `409 QUOTE_NOT_ISSUED` on acceptance.

### Script A. Sandbox governance and buyer-preview demo (zero external credentials)

Prerequisite: start the default local stack with `./deploy/single-host/up.sh` (`CRM_MAIL_PROVIDER=sandbox`, `CRM_DISABLE_AUTOMATED_OUTBOUND=1`).

| Timestamp | Screen | Action and narration |
| --- | --- | --- |
| `0:00 to 0:25` | Terminal + `/today` | Show the running single-host stack (`postgres`, `crm-api`, `crm-worker`, `crm-app`, `crm-portals`) and open `/today` and `/pipeline`. State the positioning: open-source, self-hosted sales CRM for technical founders who own their data in PostgreSQL and approve AI agent decisions. |
| `0:25 to 1:05` | Cursor or Claude Desktop (MCP) + `/pipeline` | Use a scoped agent key (`acrm_ag.<org>.<hex>`) to draft an annual recurring quote (`billing_interval: "annual"`, linked to `Velocity Cloud`) and call `crm_issue_quote` over `/v1/mcp`. Show the server pausing at `governed: "pending_approval"` with `actionId: "act_local_..."` and `/governance?warrant=act_local_...`. |
| `1:05 to 1:45` | `/governance?warrant=act_local_...` | Open the deep link, inspect the pending warrant card (target quote, recipient, amount, requesting agent slug), and select **Approve** to mint the single-use `war_local_v1` token. |
| `1:45 to 2:35` | Terminal + Buyer Deal Room (`/q/pt1....`) | Redeem the warrant in sandbox mode. Show `delivery_status: "simulated"` (`simulated: true`) leaving the quote in `pending_approval` so no buyer email is faked. Open `/q/pt1....` in read-only buyer-preview mode, download the multi-page Latin/WinAnsi PDF, and stop before signing (noting that sandbox quotes intentionally block acceptance with `409 QUOTE_NOT_ISSUED` until a real mail transport sends the quote). |
| `2:35 to 3:00` | `/governance` + GitHub README | Confirm the warrant is consumed (replay fails closed with `403 INVALID_WARRANT`), show `./deploy/single-host/up.sh` and `./deploy/single-host/up.sh --prebuilt`, and link to `docs/COMPATIBILITY.md` and `docs/KNOWN-LIMITATIONS.md`. |

### Script B. End-to-end delivery and acceptance demo (real verified sender)

Prerequisite: configure a real non-simulated mail sender (`CRM_MAIL_PROVIDER=resend` or `ses` with a verified controlled sender domain and an internal test recipient inbox) so redeeming the warrant transitions the quote to `status: "sent"`. Do not use `CRM_MAIL_PROVIDER=sandbox` or `shadow_sink`, because both return `simulated: true` and leave quotes in `pending_approval` (`409 QUOTE_NOT_ISSUED` on acceptance).

| Timestamp | Screen | Action and narration |
| --- | --- | --- |
| `0:00 to 0:30` | Terminal + `/today` | Show the stack running with a controlled delivery transport, create `Velocity Cloud`, and import the linked `$68,000` annual deal. |
| `0:30 to 1:15` | Cursor or Claude Desktop (MCP) + `/governance` | Have the scoped agent draft the `$68,000` `billing_interval: "annual"` quote via `crm_create_quote`, call `crm_issue_quote`, pause at `governed: "pending_approval"`, and approve the single-use `war_local_v1` warrant on `/governance?warrant=<actionId>`. |
| `1:15 to 2:00` | Delivery receipt + Buyer Deal Room (`/q/pt1....`) | Redeem the warrant so the controlled transport returns `delivery_status: "provider_accepted"` and transitions the quote to `status: "sent"`. Open the signed Astro 5 Buyer Deal Room (`/q/pt1....`) and select **Download PDF** to verify the Latin/WinAnsi PDF and UTF-8 HTML room. |
| `2:00 to 2:40` | Buyer Deal Room, `/pipeline`, `/subscriptions`, and `/governance` | Enter buyer details and select **Accept Quote**. Refresh `/pipeline` to show the deal moved atomically to `closed_won`, open `/subscriptions` to show the auto-materialized `$68,000` ARR canonical subscription on `Velocity Cloud`, and open `/governance` **Delivery & Operations Health** to show buyer-effect outbox completion and the consumed warrant. |
| `2:40 to 3:00` | GitHub README | Close with `./deploy/single-host/up.sh` and links to `docs/ARCHITECTURE.md`, `docs/COMPATIBILITY.md`, `docs/KNOWN-LIMITATIONS.md`, `docs/MIGRATING.md`, and `docs/BENCHMARKS.md`. |

## GitHub Release notes draft (`v2.7.0`)

```markdown
# Archway CRM v2.7.0

An open-source, self-hosted sales CRM for technical founders who want to own their customer data and safely delegate work to AI agents.

## Highlights

- **Single PostgreSQL 18 core (`112` `FORCE ROW LEVEL SECURITY` tables, `43` migrations `0001` through `0043`).** Least-privilege `crm_app` role (`NOSUPERUSER NOBYPASSRLS`), zero runtime DDL (`O(1)` `pg_catalog`), Rust/WASM `crates/crm-kernel` Filter AST compiler (`pnpm run build` compiles `crm_kernel.wasm` via `--if-missing` or opt-in SHA-256-verified `CRM_WASM_PREBUILT=1`), migration `0041` GIN hybrid search (`8.73 ms` p50 across 500k activities), and logical restore verification (`deploy/single-host/verify-restore.sql`, `scripts/test-restore-check.sh`) matching 43-file digest `1bc783355f742af7fcddf3e0179bb15f2b406c9605db0ba8b08b2c61c0e561f8`.
- **Migration v2, historical mailbox backfill, per-list custom attributes, reversible merges, and canonical subscriptions (PRs `#122` through `#130`).** Shipped chunked multi-entity Migration v2 with historical activities, inferred custom fields, CSV formula-neutralized reconciliation, and consent-preserving rollback; Gmail and Microsoft 365 historical backfill (`30` to `730` days), deal relationship scoring, and hashed-only reply-routing self-test probes; typed per-list custom attributes and reversible record merges with 1-click undo; effective-dated canonical subscriptions with quote write-through and exact multi-currency cohort NDR/GRR; and `0041` PG 18.7 GIN hybrid search plus `arpa_cents` RBAC redaction.
- **MCP `2025-06-18` `104`-tool catalog, tested SDK route parity, OpenAPI 3.1 typed contracts, and 1-command DevEx (PRs `#118`, `#120`, `#132`, `#133`, `#142`).** Expanded MCP `2025-06-18` to `104/104` Zod-derived tools (`48` read-only, `56` read-write, `11` warrant-annotated), shipped `342` TypeScript (`@archwayai/crm-sdk`) and Python (`archway-crm`) client methods with tested route parity and `61` documented excluded public, webhook, auth, and SSE routes, published typed response envelopes across `384` `/v1` JSON success operations (`707` schemas, `200` typed request bodies, `63,146` bytes hosted gzipped) with an `85`-operation live PostgreSQL 18.7 runtime conformance suite tracked in the conformance manifest and executed in CI/release runs, added `pnpm run setup`, `archway-crm doctor`, `archway-crm mcp-config`, four CI-tested `examples/`, persisted `/v1/today` `onboardingCounts`, and global `?` Radix keyboard shortcuts modal.
- **Migration v2 fidelity, provider-switch delivery ledger, Gmail `attachmentId`, merge ARR/cadence sync, `78`-journey PG 18.7 suite, and `16`-flow Playwright Chromium E2E (PRs `#137` through `#144`, Wave 16C).** Preserves imported activity bodies up to `1,048,576` chars (`1 MiB`) and `4,000`-char subjects with explicit `content_exceeds_limit` quarantine, 5-tier activity/task classification preserving completed tasks, invalid-timestamp quarantine, unkeyed activity deduplication, `plan_sha256`-bound pre-commit, partial, and post-commit reconciliation JSON/CSV, native Attio list exports with entry attribute updates and rollback, and the tracked anonymized `fixtures/` corpus; enforces provider-switch and 24-hour Resend TTL guards across buyer confirmations, quotes, compose email, and durable public form auto-replies (`crm_outbound_mail_intents`); retrieves Gmail `attachmentId` bodies on `full_content` sync and backfill with failed-fetch opt-out holds; recomputes company ARR immediately on merge and undo; repoints non-duplicate active cadences and pauses duplicates on person merge and undo; and verifies all `78` live PostgreSQL 18.7 journeys, `16` headless Chromium flows, `0` grandfathered N+1 DB loops, and `[doc-evidence-parity]` against `docs/RELEASE-EVIDENCE.json`.

## Verification and known scope boundaries

- Verified against real PostgreSQL 18.7, real loopback HTTP, and real headless Chromium (`playwright-core`) via `pnpm run verify:founder` (`78`-journey suite, including real `pg_dump` + `psql` restore and incremental `0001..0030` to `0043` upgrade), `CRM_REQUIRE_BROWSER=1 pnpm run verify:ui:prod` (`16` Next.js + Astro flows against live `crm-api` and PostgreSQL 18.7), `apps/api/test/openapi-runtime-conformance-live-pg.test.mjs` (`85` live-PG validated OpenAPI operations), `pnpm run evidence:check`, and `pnpm run verify:release` (`7` fail-closed gates), using deterministic local adapters for external providers.
- Single-host Docker Compose (`deploy/docker-compose.prod.yml`) passed build, empty install (`CRM_SEED_DEMO_RECORDS=0`, `5` of `5` healthy containers), `pg_dump` (`321,516` bytes), `psql` restore (`CRM_RESTORE_READY`, `103` `FORCE RLS` tables, `104` public tables, `38` migrations, exact 38-file digest `9e16af7a4d8767a685488ec0b24419442a23d5ddbddc79b8e1c8cacc96902a2b`), and `crm_app` runtime privilege smoke on native `linux/arm64` and Rosetta 2 OCI `linux/amd64` (ELF `0x003e` `EM_X86_64`) at commit `7cf01de` (`2027-01-01`).
- Tagged multi-arch container releases pass through the `verify-candidate` gate (including `verify:founder` and `verify:ui:prod`) in `.github/workflows/release-images.yml` and attach SHA-256-verified `crm_kernel.wasm`, `archway-crm-extension.zip`, and `SHA256SUMS.txt`.
- Two external operator gates remain documented in `docs/OSS-RELEASE-CHECKLIST.md`, covering live third-party provider accounts (real Gmail, Microsoft 365, Apollo, Slack, and Resend/SES) and a native non-Rosetta `x86_64` Linux host Docker check through migration `0043`.
- See `docs/ARCHITECTURE.md`, `docs/COMPATIBILITY.md`, `docs/KNOWN-LIMITATIONS.md`, and `docs/BENCHMARKS.md` for package ownership, the four-type compatibility summary, the 104-tool MCP workflow matrix, 500k-activity benchmarks, and operational bounds.

## Container images

Multi-arch (`linux/amd64`, `linux/arm64`) images publish to `ghcr.io/archway-ai/crm-{api,worker,app,portals}:2.7.0` after `verify-candidate` succeeds.
```

## X launch thread draft

1. Archway CRM is an open-source, self-hosted sales CRM for technical founders who want to own their customer data and safely delegate work to AI agents. Apache-2.0, zero `ee/` paywalls, PostgreSQL 18 only, no Redis or Kafka. https://github.com/Archway-AI/archway-crm
2. Data integrity lives in PostgreSQL 18, with `112` tenant-scoped `FORCE ROW LEVEL SECURITY` tables across `43` migrations, least-privilege `crm_app` (`NOSUPERUSER NOBYPASSRLS`), zero runtime DDL (`O(1)` `pg_catalog`), canonical ISO-4217 minor-unit money, non-deletable email suppressions, a Rust/WASM query compiler (`crates/crm-kernel`), and `8.73 ms` p50 GIN hybrid search across 500k activities.
3. AI agents connect over a default-deny `104`-tool MCP `2025-06-18` server (`48` RO, `56` RW) with Zod-derived schemas, `archway-crm mcp-config`, keyset cursor pagination, and cross-process PostgreSQL hourly mutation budgets. Eleven warrant-annotated tools plus server-enforced agent cadences pause at `/governance` for a single-use human approval warrant.
4. Built for B2B sales operations, shipping Migration v2 with `1 MiB` activity fidelity, pre-commit reconciliation, native Attio lists, and consent-preserving rollback, Gmail and M365 historical backfill and reply-routing self-tests, typed per-list custom attributes, reversible merges with ARR and cadence sync, canonical subscriptions with Customer-Cohort NRR, and `342` TypeScript and Python client methods (`61` documented excluded routes).
5. Honest scope and clear docs. Bring your own Gmail, Microsoft 365, IMAP, Resend/SES, BYO Apollo (`ApolloProspectModal`, no bundled contact DB), and Slack App. Read `docs/ARCHITECTURE.md`, `docs/COMPATIBILITY.md`, `docs/KNOWN-LIMITATIONS.md`, and `docs/BENCHMARKS.md`. Start locally with `pnpm run setup` or Docker (`./deploy/single-host/up.sh`).

## Product Hunt listing draft

> **Launch gate note.** Hold the Product Hunt launch until an operator completes a full live-provider first-10-minutes walkthrough (real sign-up, CSV import, real Gmail or M365 connect, pipeline, BYO Apollo prospect, send email, issue quote, buyer acceptance) with zero terminal intervention after install.

### Tagline

`Self-hosted Postgres CRM with approval-gated AI agents.`

### Short description (239 characters, max 260)

`An open-source, self-hosted sales CRM for technical founders who want to own their customer data and safely delegate work to AI agents. Runs on PostgreSQL 18 alone with MCP warrants, Buyer Deal Rooms, and BYO mail and enrichment providers.`

### Maker first comment

Hey Product Hunt. We built Archway CRM as an open-source, self-hosted sales CRM for technical founders who want to own their customer data and safely delegate work to AI agents.

Run `./deploy/single-host/up.sh` for an empty workspace (or pass `--seed` for a `b2b-core` SaaS demo). One single-host Compose stack starts PostgreSQL 18 (`112` `FORCE RLS` tables across `43` migrations), the Hono API with Rust/WASM query compilation, the background worker, the Next.js 16 operator app, and Astro 5 Buyer Deal Rooms, with no Redis, Kafka, or Temporal required.

What ships in `v2.7.0`:

- **Human-approved AI agents via local PostgreSQL warrants.** Connect Claude Desktop, Cursor, Codex, or custom MCP `2025-06-18` clients to `104` tools (`archway-crm mcp-config`) with exact-name allowlists, Zod-derived input schemas, cursor pagination, and cross-process PostgreSQL hourly mutation budgets. Eleven warrant-annotated tools plus server-enforced agent cadence proposals pause until you approve a single-use `war_local_v1` warrant on `/governance`.
- **Sales pipeline, canonical subscriptions, quotes, Buyer Deal Rooms, and verified calendar bookings.** Track effective-dated subscriptions and exact multi-currency cohort NDR/GRR, issue signed UTF-8 HTML buyer rooms alongside downloadable multi-page Latin/WinAnsi PDFs, enforce explicit quote lifecycle and atomic multi-signer acceptance, verify real Google Calendar or Microsoft 365 availability with separated event and video join links, and prevent double-bookings with PostgreSQL `btree_gist` exclusion constraints.
- **Practical founder operations without raw SQL.** Migrate from HubSpot, Salesforce, Attio, Folk, or Apollo with Migration v2 (historical activities, inferred custom fields, CSV reconciliation, consent-preserving rollback), organize typed per-list custom attributes, undo merges in 1 click, search and enrich with your own Apollo key in `ApolloProspectModal`, run Gmail or M365 historical backfill and reply-routing self-tests, and resolve interrupted sends or outbox retries in 1 click on `/governance`.

Try the live preview at `https://crm.archwayai.com` or self-host from GitHub. Read `docs/ARCHITECTURE.md`, `docs/COMPATIBILITY.md`, and `docs/KNOWN-LIMITATIONS.md` for honest scope details, and tell us which agent-assisted sales workflow you want to govern next.

### Ordered gallery captions

Upload the five verified images from `docs/assets/` in this order:

1. **Today workspace (`/today`).** `docs/assets/crm-today-workspace.png` (2880x1800, 117 KB) shows pending quote approvals, rotting deal SLA alerts, and prioritized follow-up tasks.
2. **B2B Sales pipeline board (`/pipeline`).** `docs/assets/crm-pipeline-board.png` (2880x1800, 92 KB) shows weighted revenue totals, stage probabilities, Stage-Gate Blueprints, and rotting SLA indicators.
3. **Ask and Act (`/ask`).** `docs/assets/crm-ask-workspace.png` (2880x1800, 126 KB) combines compiled deal tables, inline SVG charts, grounded record citations, and approval-gated action cards delivered over SSE.
4. **Companies directory (`/directory/company`).** `docs/assets/crm-directory-companies.png` (2880x1800, 70 KB) shows spreadsheet navigation, saved views, natural-language filters, CSV import presets, and **Find prospects (Apollo)**.
5. **Interactive Buyer Deal Room (`/q/[token]`).** `docs/assets/crm-deal-room-portal.png` (1440x900, 68 KB) runs on Astro 5 with HMAC-signed tokens, live quote line items, downloadable multi-page Latin/WinAnsi PDFs alongside full UTF-8 HTML rooms, and shared mutual action plans.

## Release tag checklist (held for operator approval)

Do not execute these release commands until the operator gives explicit go-ahead:

1. Confirm `main` and PR CI are green across all checks (`.github/workflows/ci.yml` 5 top-level jobs: `rust-and-wasm`, `next-app`, `workspace` including `pnpm run evidence:check`, the `78`-journey PostgreSQL 18.7 suite, and the `16`-flow Chromium E2E suite, `typescript-and-postgres18`, and `standalone`, plus Vercel checks), and confirm `pnpm run verify:founder` (`78` journeys, including real `pg_dump` + `psql` restore and incremental `0001..0030` to `0043` upgrade check), `CRM_REQUIRE_BROWSER=1 pnpm run verify:ui:prod` (`16` `playwright-core` Chromium flows across Next.js and Astro), `apps/api/test/openapi-runtime-conformance-live-pg.test.mjs`, and `pnpm run verify:release` pass.
2. Complete the two operator pre-announcement gates in `docs/OSS-RELEASE-CHECKLIST.md` (native non-Rosetta `x86_64` Linux host Docker Compose restore check on `0001` through `0043` with 43-file digest `1bc783355f742af7fcddf3e0179bb15f2b406c9605db0ba8b08b2c61c0e561f8`, since native `linux/arm64` and Rosetta 2 OCI `linux/amd64` passed at commit `7cf01de` through migration `0038`, plus authorized live Gmail, Microsoft 365, Apollo, Slack, and Resend/SES checks).
3. Confirm `CHANGELOG.md` has an accurate dated release section aligned with all merged PRs.
4. Cut the annotated release tag:
   ```sh
   git tag -a v2.7.0 -m "Archway CRM v2.7.0"
   git push origin v2.7.0
   ```
5. Wait for `.github/workflows/release-images.yml` (`verify-candidate` gate including `verify:founder` and `verify:ui:prod`, followed by multi-arch builds) to publish `linux/amd64` and `linux/arm64` images to `ghcr.io/archway-ai/crm-{api,worker,app,portals}` tagged `2.7.0`, `2.7`, `2`, and `latest`.
6. Publish the GitHub Release for `v2.7.0`, then post Show HN and the X thread (and Product Hunt once live-provider first-10-minutes walkthrough passes) with the 3-minute demo recording, the five gallery screenshots, and links to `docs/ARCHITECTURE.md`, `docs/COMPATIBILITY.md`, `docs/KNOWN-LIMITATIONS.md`, `docs/MIGRATING.md`, `docs/MAILBOX-OAUTH-SETUP.md`, `docs/SLACK-SETUP.md`, and `docs/BENCHMARKS.md`.
