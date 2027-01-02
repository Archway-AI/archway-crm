# Known limitations, upgrade policy, and standalone operation

This document lists concrete limitations in Archway CRM `v2.7.0`, defines the database upgrade and schema compatibility policy, and explains how to run Archway CRM independently of other Archway services.

## Known limitations (v2.7.0)

### Quote PDF character repertoire (Latin/WinAnsi boundary)

`packages/contracts/src/quote-pdf.ts` renders zero-dependency multi-page Latin/WinAnsi `%PDF-1.4` quote downloads without embedded CJK, Arabic, or Cyrillic TrueType fonts. Characters outside the WinAnsi Latin repertoire are replaced with `?` during PDF rendering, and `GET /v1/public/quotes/:token/pdf` emits `X-Quote-PDF-Charset: winansi` and `X-Quote-PDF-Unsupported-Glyphs: <count>` on every response (`0` for WinAnsi Latin text, or `> 0` when unsupported glyphs occur) so clients and operators can detect substitutions. The Astro 5 HTML Buyer Deal Room (`/q/[token]`) renders full UTF-8 text without substitution and remains the complete international view until embedded non-Latin TrueType PDF fonts ship.

### Outbound mail delivery safeguards, provider switching, and 24-hour TTLs

Transactional mail transports declare `supportsProviderIdempotency` (`packages/mail/src/index.ts`). Resend supports provider-side idempotency keys (`true`) within a 24-hour window (`RESEND_IDEMPOTENCY_TTL_MS`), while AWS SES (and any transport where `supportsProviderIdempotency` is `false`) does not (`false`). `CRM_MAIL_PROVIDER` accepts `resend`, `ses`, `sandbox`, or `shadow_sink` (SMTP is Lane 1 rep mailbox transport rather than a `CRM_MAIL_PROVIDER` option).

Archway CRM guards each outbound path separately rather than through one universal table:

- **Compose emails and public form auto-replies (`crm_outbound_mail_intents`).** `compose-email` and public form auto-replies (`form_submission:<id>:auto_reply`) persist durable intents with provider-switch and 24-hour idempotency TTL guards. Ambiguous SES lost responses mark `delivery_uncertain`, block retries across restarts or transport switches with `409 EMAIL_DELIVERY_UNCERTAIN` (or suppress duplicate form auto-replies), and surface in `/v1/ops/delivery-health`.
- **Cadence sends (`crm_cadence_dispatch_claims` and `crm_mailbox_daily_sends`).** Automated sequence steps reserve dispatch claims and atomic per-mailbox UTC daily send caps before sending.
- **Quote issuance (`crm_quotes` attempt receipts).** Initial quote proposals (`deliverQuoteProposalEmail`) track per-attempt provider state, reuse the exact Resend idempotency key on governed retries within 24 hours, fail closed with `409 QUOTE_DELIVERY_UNCERTAIN` across provider switches (including a Resend `502`, then Resend `422`, then a switch to SES) or past the 24-hour Resend TTL, and transition uncertain quotes to `delivery_status = 'delivery_uncertain'`.
- **Buyer confirmations (`crm_buyer_effect_outbox`).** Quote acceptance and booking confirmation (`booking_created`) outbox items persist `mail_attempt_started` receipts and dead-letter with zero send attempts and `delivery_uncertain_provider` on unresolved SES attempts, provider switches (SES to Resend or Sandbox), or expired 24-hour Resend windows.

Operators inspect provider logs and reconcile uncertain items on `/governance` via admin-only `POST /v1/ops/delivery-health/outbound-mail/:intentKey/confirm-sent`, `POST /v1/ops/delivery-health/outbound-mail/:intentKey/release-for-retry`, `POST /v1/ops/delivery-health/buyer-outbox/:effectKey/confirm-sent`, `POST /v1/ops/delivery-health/quotes/:quoteId/confirm-sent`, or `POST /v1/ops/delivery-health/quotes/:quoteId/release-for-retry` (only after proving the provider never accepted the message).

### Bounded CSV exports and migration payload sizes

- **Filtered CSV export (`POST /v1/objects/:slug/export.csv`).** Capped at `50,000` rows (`MAX_EXPORT_ROWS_CAP`) or `25 MiB` (`MAX_EXPORT_BYTES`) per request (`apps/api/src/routes-export.ts`). The API buffers page chunks in memory before sending the response so `X-Export-Row-Count`, `X-Export-Truncated`, `X-Export-Limit-Rows`, and `X-Export-Limit-Bytes` headers are exact. Asynchronous background CSV export jobs are not implemented yet.
- **Incumbent CSV migration (`POST /v1/import/migrate`).** Capped at `4 MiB` of combined UTF-8 CSV text (`MAX_MIGRATION_CSV_BYTES`) inside a `5 MiB` HTTP request body limit (`LARGE_CSV_BODY_LIMIT_BYTES` in `packages/contracts/src/index.ts`). Split larger migrations into batches of companies, contacts, and deals.
- **Analytics snapshot export (`GET /v1/analytics/snapshots/export.ndjson`).** Uses keyset cursor pagination up to `50,000` rows per page (`MAX_SNAPSHOT_EXPORT_LIMIT`) with explicit `X-Export-Next-Cursor` headers.

### REST idempotency receipt buffer cap and retry key requirement

Authenticated REST mutations with an `Idempotency-Key` header persist receipts in `crm_rest_idempotency_keys` (`packages/db/src/idempotency.ts`, `apps/api/src/idempotency-reconcile.ts`, `apps/api/src/app.ts`) with a 15-minute TTL (`DEFAULT_REST_IDEMPOTENCY_TTL_MS`), 20-second active lease heartbeats (`DEFAULT_REST_IDEMPOTENCY_HEARTBEAT_MS`), and 60-second stale in-progress reclaim (`DEFAULT_REST_IDEMPOTENCY_STALE_IN_PROGRESS_MS`). Response capture buffers up to `512 KiB` (`MAX_IDEMPOTENCY_RESPONSE_BYTES = 512 * 1024`) from a cloned stream. Responses above `512 KiB` prevent duplicate execution on replay, and store a compact receipt that omits the original body with `x-idempotency-body-omitted: true`.

First-party composers (`Record360View` and `InboxWorkspace`) generate and retain a stable client `Idempotency-Key` across retries (`apps/app/src/lib/composer-idempotency.ts`). On quote issue, `compose-email`, public booking, and chunked CSV import, stale-claim reconciliation inspects committed records (`rest_idempotency_key` columns from migration `0036` and `crm_outbound_mail_intents`) before reclaiming an interrupted claim, and quote issue and public booking complete receipts inside the business transaction where practical. External API callers must also preserve the original `Idempotency-Key` across retries. If an ambiguous or unconfirmed write cannot be reconciled, the row enters non-reclaimable `receipt_uncertain` (excluded from stale reclaim and TTL sweeps) and retries fail closed with `409 IDEMPOTENCY_RECEIPT_UNCERTAIN` until the caller inspects the target resource.

### Ask SSE delivery behavior

`POST /v1/agent/ask/stream` (`streamAskV24Events` in `packages/workers/src/ask-v24-engine.ts`) runs the tool calls and builds the answer before streaming `status`, `tool_call`, `delta`, `artifact`, `schema_proposal`, `pipeline_proposal`, `proposal`, and `done` events over `text/event-stream`. It delivers generated answers and tool traces over SSE rather than streaming incremental provider tokens during model generation.

### Historical mailbox backfill scope

When you connect a Gmail or Microsoft 365 mailbox, initial bootstrap loads recent messages before incremental sync, and operators can launch bounded historical backfill jobs (`30`, `90`, `180`, `365`, or `730` days) via `POST /v1/mailboxes/:id/backfill` or `/governance?section=mailboxes` with pause, resume, cancel, and HTTP `429` backoff. Historical range backfill is unsupported for `imap_smtp` and `bcc` mailboxes (`422 UNSUPPORTED_BACKFILL_PROVIDER`).

### Multi-value contact fields

Contact suppression, inbound reply resolution, and lookup index primary, secondary, and historical email addresses in `crm_contact_email_identities` alongside `crm_people.emails_json`, extract multi-column and multi-value CSV email fields across both the generic browser CSV wizard and incumbent migrations, and scan legacy `custom_fields` email keys inside SQL suppression checks. Curated lists support typed per-list custom attributes (`PATCH /v1/lists/:slug/attributes`), while indexed secondary company domains are not implemented yet.

### Apollo credit estimation, confidence gating, and phone reveals

- `POST /v1/enrichment/apollo/search` estimates required enrichment credits (`credits_estimated_to_enrich` in `apps/api/src/routes-gtm-compat.ts`) at `1` credit per contact needing enrichment. Actual credit consumption depends on your Apollo plan and which fields Apollo reveals.
- Low-confidence, conflicting, probable, or identity-less bulk Apollo responses never overwrite existing contact records automatically (`packages/workers/src/enrichment-providers.ts`). Matching `apollo_id` responses with conflicting name or domain are classified `conflicting`, and emails with `email_confidence < 0.5` are withheld from automatic verification.
- Apollo phone number reveals (`reveal_phone_number: true`) are unsupported and fail closed with `422 APOLLO_PHONE_REVEAL_UNSUPPORTED` because asynchronous webhook callback handling (`webhook_url`) is not wired.
- Archway CRM does not include a bundled prospect contact database or phone dialer. You supply your own `env:CRM_ENRICH_APOLLO_KEY` credential.

### Migration v2 scope boundaries

- Migration v2 (`POST /v1/migrations/jobs`, Migration Studio UI, and `archway-crm import`) automates chunked companies, contacts, deals, historical activities (full body preservation up to `1,048,576` chars and `4,000`-char subjects with explicit `content_exceeds_limit` quarantine), 5-tier activity/task classification preserving completed tasks, invalid-timestamp quarantine, unkeyed activity deduplication, native Attio list exports with entry attribute updates, inferred custom fields, `plan_sha256`-bound pre-commit, partial, and post-commit reconciliation JSON and CSV, and conflict-aware consent-preserving rollback (`POST /v1/migrations/jobs/:id/rollback`, keeping `crm_email_suppressions` and `withdrawn` consent intact).
- Active third-party outreach sequence templates, step enrollments, and proprietary workflow definitions from HubSpot, Salesforce, Folk, or Apollo are not auto-migrated. Recreate sequences in Archway CRM after importing opt-outs and verifying suppression.

### OpenAPI runtime response validation coverage

OpenAPI 3.1 (`/v1/openapi.json`) documents `339` paths, `406` total operations (`400` `/v1` operations), and typed response envelopes across `384` `/v1` JSON success operations (`705` schemas, `62,865` bytes hosted and `62,838` bytes local gzipped, backed by [RELEASE-EVIDENCE.json](RELEASE-EVIDENCE.json)), verified across three tiers:

1. **Route coverage, path-parameter parity, and SDK route parity across all `400` `/v1` operations (`339` paths).** `apps/api/test/rest-idempotency-and-openapi-live-pg.test.mjs` verifies every registered `/v1` route and path-parameter name against live Hono `app.routes`. `packages/sdk/test/openapi-sdk-parity.test.mjs` and `packages/sdk-python/tests/test_openapi_parity.py` verify `342` TypeScript and Python client methods with tested route parity and `61` documented excluded public, webhook, auth, and SSE routes.
2. **Typed response envelopes across `384` `/v1` JSON success operations and `200` typed request bodies.** `apps/api/src/openapi-domain-schemas.ts` defines `705` schemas wired across `/v1` JSON success envelopes (`0` all-unconstrained response operations, `0` ok-only operations, `0` `OkEnvelope`). `apps/api/test/openapi-parameter-parity.test.mjs` runs bidirectional runtime query and path parameter spying across `32` probed operations (`31` paths) and verifies `11` Zod component schemas.
3. **Live PostgreSQL 18.7 runtime conformance suite across `85` operations.** `apps/api/test/openapi-runtime-conformance-live-pg.test.mjs` executes `85` distinct operations tracked in `apps/api/test/openapi-runtime-conformance-manifest.mjs` and executed in CI and release runs across companies, people, deals, activities, tasks, quotes, subscriptions, SaaS metrics, Migration v2, lists, merges, hybrid search, delivery health, buyer-outbox retry drain, mailboxes, backfill, compose-email, bookings, reports bootstrap, governance bootstrap, agents, agent eval runs, proposals, warrants, MCP, views, and webhooks against live PostgreSQL 18.7. It validates every live HTTP JSON payload (including `401` and `404` `ErrorEnvelope` responses) with required-key and property-overlap checks against `buildCrmOpenApiSpec()`. Secondary operations beyond those `85` core live-PG routes remain covered by structural schema checks and `apps/api/test/openapi-strict-response-contracts.test.mjs` alongside live PostgreSQL 18 contract checks in Journeys 52, 56, and 61 through 78.

### Live third-party provider verification gate

Automated CI tests run against real PostgreSQL 18, real loopback HTTP, and real headless Chromium (`playwright-core`) with deterministic local provider adapters. End-to-end verification against real operator-held Google (Gmail and Google Calendar), Microsoft 365 (Graph Mail and Calendar), Apollo, Slack, Resend, and AWS SES accounts remains an open pre-deployment gate tracked in [OSS-RELEASE-CHECKLIST.md](OSS-RELEASE-CHECKLIST.md).

### Native non-Rosetta `x86_64` Linux host verification gate

`deploy/docker-compose.prod.yml` passed production builds, empty installs (`CRM_SEED_DEMO_RECORDS=0`, `5` of `5` healthy containers), `pg_dump` (`321,516` bytes), `psql` restore (`CRM_RESTORE_READY`, `103` `FORCE RLS` tables, `104` public tables, `38` migrations, exact 38-file digest `9e16af7a4d8767a685488ec0b24419442a23d5ddbddc79b8e1c8cacc96902a2b`), and `crm_app` runtime privilege smoke on `2027-01-01` at commit `7cf01de` on native `linux/arm64` and Rosetta 2 OCI `linux/amd64` (verified ELF `0x003e` `EM_X86_64` on all `5` containers). Native non-Rosetta `x86_64` Linux host verification through current migration `0043` (`112` `FORCE RLS` tables, 43-file digest `1bc783355f742af7fcddf3e0179bb15f2b406c9605db0ba8b08b2c61c0e561f8`) remains an open operator gate in [OSS-RELEASE-CHECKLIST.md](OSS-RELEASE-CHECKLIST.md).

### Benchmark scale boundaries

Published measurements in [BENCHMARKS.md](BENCHMARKS.md) cover both mid-sized LAN-tunneled workspaces (`5,000` companies, `2,000` people, `600` deals) and a single-host PostgreSQL 18.7 scale benchmark at `5,000` companies, `25,000` people, `5,000` deals, `500,000` activities, `10,000` links, `2,500` deal line items, `2,000` custom `subscription` records, and `8,000` `crm_field_index` rows under `FORCE ROW LEVEL SECURITY` (`scripts/benchmark-scale.mjs`, warm shared buffers, selective `0.01%` query). Per-stage keyset cursor pagination keeps Pipeline Kanban at `17.76 ms` p50 across 5,000 deals (`2.18 ms` to `2.48 ms` p50 on deep page-20 cursors), and migration `0041` (`public.crm_hybrid_search_candidate_ids`) enables GIN FTS and trigram `Bitmap Index Scan` lookups under `FORCE ROW LEVEL SECURITY`, reducing `POST /v1/search/hybrid` over 500,000 activities to `8.73 ms` p50 (`69.51x` faster than paired `606.81 ms` on `0001..0038` with fixed application code, and `206.5x` faster than the prior `1,802.49 ms` historical baseline; `4.84 ms` SQL exec, `0` shared reads). Two scale boundaries remain open:

- **High-frequency hybrid search terms and zero-match fallback depth.** Selective hybrid queries run in `8.73 ms` p50 over 500,000 activities (`0.01%` selectivity). Very common terms matching tens of thousands of activities inside one tenant will scan larger GIN posting lists before `LIMIT 50`. Zero-match fallback queries are bounded to `250` recent activities via `crm_activities_org_occurred_id_idx` and `200` recent rows per other table rather than scanning full history.
- **Million-row multi-tenant and cold-disk workloads.** Workloads at `50,000` companies, `250,000` contacts, and `1,000,000+` activities across multiple concurrent tenants with cold-disk cache eviction have not been benchmarked yet.

### Large core source files

Waves 11 through 16 modularized `apps/api/src/app.ts` (`14,489` to `564` lines, `-96.1%`, zero import cycles across `app-context.ts`, `middleware/auth-and-idempotency.ts`, `services/`, and 7 `routes/*.ts` modules), `packages/db/src/phase4.ts` (`126` lines), `packages/db/src/phase2.ts` (`231` lines), `packages/mcp/src/index.ts` (`327` lines), and `apps/app/src/app/api/crm/[...path]/route.ts` (`298` lines). One legacy core repository file (`packages/db/src/repository.ts` at `9,872` lines) remains large, and incremental repository extraction continues as tracked in [ARCHITECTURE.md](ARCHITECTURE.md).

## Upgrade and schema compatibility policy

Archway CRM maintains forward-only schema integrity in PostgreSQL 18:

1. **Forward-only numbered SQL migrations (`0001` through `0043`).** Every schema change lands as a new contiguous file under `sql/NNNN_<name>.sql` (`43` migrations, `112` `FORCE ROW LEVEL SECURITY` tenant tables, `113` `public` tables). Historical migrations listed in [sql/frozen-migrations.json](../sql/frozen-migrations.json) are immutable. `applyCrmMigrations()` verifies recorded SHA-256 checksums in `public.crm_schema_migrations` under a PostgreSQL session advisory lock and refuses to run if any historical file changed, disappeared, or appeared out of order.
2. **Backup and restore verification before every upgrade.** Stop `crm-worker` and automated outbound senders, capture a logical backup with [deploy/single-host/backup.sh](../deploy/single-host/backup.sh), apply migrations with `archway-crm migrate`, and verify restored copies with [deploy/single-host/verify-restore.sql](../deploy/single-host/verify-restore.sql) (`CRM_RESTORE_READY`) and the exact 43-file migration manifest digest `1bc783355f742af7fcddf3e0179bb15f2b406c9605db0ba8b08b2c61c0e561f8` in [deploy/DEPLOY.md](../deploy/DEPLOY.md#verify-migration-history-before-promotion).
3. **No automated down-migrations.** Rolling back a schema release requires restoring the pre-upgrade PostgreSQL backup and pinning `crm-api`, `crm-worker`, `crm-app`, and `crm-portals` to the matching container tag.
4. **Semantic versioning policy.** Patch releases (`2.7.x`) ship bug fixes and backward-compatible additive changes. Minor releases (`2.x.0`) may add forward-only SQL migrations, optional fields, and new MCP tools while preserving documented `/v1` contracts. Breaking API, auth, or default-behavior changes are documented with explicit upgrade and rollback instructions in [CHANGELOG.md](../CHANGELOG.md).

## Running Archway CRM independently

Archway CRM runs its entire core CRM stack on **PostgreSQL 18 alone**, with zero dependency on other Archway services (`archway-flows`, `archway-connections`, `archway-campaigns`, `archway-helpdesk`, `archway-console`, or an external Action Ledger).

Every standalone component works out of the box after `./deploy/single-host/up.sh` (or `pnpm run setup` for local development):

- **Control plane API (`apps/api`, port `4201`).** Serves the REST `/v1` API, OpenAPI 3.1 explorer (`/v1/docs`), Rust/WASM query compiler (`crates/crm-kernel`), standalone email and password sign-in (`crm_local_users`), single-use local PostgreSQL approval warrants (`PostgresLocalActionLedger` in `crm_local_warrants`), and the `104`-tool MCP `2025-06-18` server (`/v1/mcp`). It also runs 5-second outbox recovery timers (`crm_buyer_effect_outbox`, plus `crm_connections_outbox` when `ARCHWAY_CONNECTIONS_URL` is configured outside shadow mode) and on-demand semantic embedding reindexing (`POST /v1/search/embeddings/reindex`).
- **Background worker (`packages/workers`).** Polls PostgreSQL directly for mailbox sync sweeps, cadence ticks, webhook retries, rotting deal escalations, expired snoozed inbox thread reopening, queued playbook drains, and auto-capture scans. No Redis, Kafka, or Temporal service is required.
- **Operator web app (`apps/app`, port `3020`).** Runs the Next.js 16 workspace (`/sign-in`, `/today`, `/pipeline`, `/inbox`, `/subscriptions`, `/directory/[slug]`, `/records/[slug]/[id]`, `/ask`, `/reports`, `/catalog`, and `/governance`).
- **Buyer portals (`apps/portals`, port `4321`).** Runs Astro 5 public quote rooms (`/q/[token]`), lead forms (`/apply/[token]`), booking pages (`/book/[token]`), and pricing estimators (`/estimate/[token]`).
- **Clients and SDKs.** `packages/cli` (`archway-crm` and `mcp-stdio`), `packages/sdk` (`@archwayai/crm-sdk`), `packages/sdk-python` (`archway-crm`), and `apps/extension` (Manifest V3 Chromium Clipper) talk directly to `apps/api`.

Optional external integrations stay inactive unless you explicitly configure them:

- Leave `ARCHWAY_CONSOLE_*` unset to use standalone local authentication at `/sign-in`.
- Leave `ARCHWAY_ACTION_LEDGER_URL` unset to use standalone local PostgreSQL warrants at `/governance?warrant=<actionId>` and `/governance?proposal=<id>`.
- Leave `ARCHWAY_CONNECTIONS_URL` unset to disable outbound event delivery to `archway-connections`.
- Omit `--profile temporal` in Docker Compose to run without Temporal.
