# Known limitations, upgrade policy, and standalone operation

This document lists concrete limitations in Archway CRM `v2.7.0`, defines the database upgrade and schema compatibility policy, and explains how to run Archway CRM independently of other Archway services.

## Known limitations (v2.7.0)

### Bounded CSV exports and migration payload sizes

- **Filtered CSV export (`POST /v1/objects/:slug/export.csv`):** Capped at `50,000` rows (`MAX_EXPORT_ROWS_CAP`) or `25 MiB` (`MAX_EXPORT_BYTES`) per request (`apps/api/src/routes-export.ts`). The API buffers page chunks in memory before sending the response so `X-Export-Row-Count`, `X-Export-Truncated`, `X-Export-Limit-Rows`, and `X-Export-Limit-Bytes` headers are exact. Asynchronous background CSV export jobs are not implemented yet.
- **Incumbent CSV migration (`POST /v1/import/migrate`):** Capped at `4 MiB` of combined UTF-8 CSV text (`MAX_MIGRATION_CSV_BYTES`) inside a `5 MiB` HTTP request body limit (`LARGE_CSV_BODY_LIMIT_BYTES` in `packages/contracts/src/index.ts`). Split larger migrations into batches of companies, contacts, and deals.
- **Analytics snapshot export (`GET /v1/analytics/snapshots/export.ndjson`):** Uses keyset cursor pagination up to `50,000` rows per page (`MAX_SNAPSHOT_EXPORT_LIMIT`) with explicit `X-Export-Next-Cursor` headers.

### REST idempotency receipt buffer cap and retry key requirement

Authenticated REST mutations with an `Idempotency-Key` header persist receipts in `crm_rest_idempotency_keys` (`packages/db/src/idempotency.ts`, `apps/api/src/idempotency-reconcile.ts`, `apps/api/src/app.ts`) with a 15-minute TTL (`DEFAULT_REST_IDEMPOTENCY_TTL_MS`), 20-second active lease heartbeats (`DEFAULT_REST_IDEMPOTENCY_HEARTBEAT_MS`), and 60-second stale in-progress reclaim (`DEFAULT_REST_IDEMPOTENCY_STALE_IN_PROGRESS_MS`). Response capture buffers up to `512 KiB` (`MAX_IDEMPOTENCY_RESPONSE_BYTES = 512 * 1024`) from a cloned stream. Responses above `512 KiB` prevent duplicate execution on replay, and store a compact receipt that omits the original body with `x-idempotency-body-omitted: true`.

On quote issue, `compose-email`, public booking, and chunked CSV import, stale-claim reconciliation inspects committed records (`rest_idempotency_key` columns from migration `0036` and `crm_outbound_mail_intents`) before reclaiming an interrupted claim, and quote issue and public booking complete receipts inside the business transaction where practical. Callers must preserve the original `Idempotency-Key` across retries. If an ambiguous or unconfirmed write cannot be reconciled, the row enters non-reclaimable `receipt_uncertain` (excluded from stale reclaim and TTL sweeps) and retries fail closed with `409 IDEMPOTENCY_RECEIPT_UNCERTAIN` until the caller inspects the target resource.

### Ask SSE delivery behavior

`POST /v1/agent/ask/stream` (`streamAskV24Events` in `packages/workers/src/ask-v24-engine.ts`) runs the tool calls and builds the answer before streaming `status`, `tool_call`, `delta`, `artifact`, `schema_proposal`, `pipeline_proposal`, `proposal`, and `done` events over `text/event-stream`. It delivers generated answers and tool traces over SSE rather than streaming incremental provider tokens during model generation.

### Gmail initial sync depth

When you connect a Gmail mailbox, initial bootstrap (`GmailWorkspaceAdapter` in `packages/mail/src/lane1.ts`) fetches up to `50` recent messages before transitioning to incremental `historyId` synchronization and multi-tick bounded `nextPageToken` reconciliation. Full historical mailbox archive backfill is not implemented.

### Multi-value contact fields

Contact suppression and lookup index primary, secondary, and historical email addresses in `crm_contact_email_identities` alongside `crm_people.emails_json`, and incumbent Attio imports preserve secondary emails and domains in `custom_fields.secondary_emails` and `custom_fields.secondary_domains`. Native multi-value UI columns and indexed secondary company domains are not implemented yet.

### Apollo credit estimation and phone reveals

- `POST /v1/enrichment/apollo/search` estimates required enrichment credits (`credits_estimated_to_enrich` in `apps/api/src/routes-gtm-compat.ts`) at `1` credit per contact needing enrichment. Actual credit consumption depends on your Apollo plan and which fields Apollo reveals.
- Apollo phone number reveals (`reveal_phone_number: true`) are unsupported and fail closed with `422 APOLLO_PHONE_REVEAL_UNSUPPORTED` because asynchronous webhook callback handling (`webhook_url`) is not wired.
- Archway CRM does not include a bundled prospect contact database or phone dialer. You supply your own `env:CRM_ENRICH_APOLLO_KEY` credential.

### Migration gaps and manual rollback

- Bulk CSV migration does not yet automate historical notes, timeline activities, historical meetings, Attio list-entry custom attributes, or active sequence enrollments. See [COMPATIBILITY.md](COMPATIBILITY.md) for the full feature-by-feature table.
- Automated batch reversal is not implemented. Every imported record logs an audit event containing `import_batch_id`, and rolling back a production import requires restoring a pre-migration PostgreSQL backup taken with [deploy/single-host/backup.sh](../deploy/single-host/backup.sh).

### OpenAPI runtime response validation coverage

OpenAPI 3.1 (`/v1/openapi.json`) documents `309` paths, `372` total operations (`366` `/v1` operations), and `242` component schemas, verified across three distinct tiers:

1. **Route coverage and path-parameter name parity across all `366` `/v1` operations (`309` paths):** `apps/api/test/rest-idempotency-and-openapi-live-pg.test.mjs` verifies every registered `/v1` route and path-parameter name against live Hono `app.routes`, along with typed JSON request bodies.
2. **Bidirectional runtime query and path parameter spying and live contract checks:** `apps/api/test/openapi-parameter-parity.test.mjs` runs bidirectional runtime query and path parameter spying across `32` probed operations (`31` paths, including pipeline and stage deletion) and verifies `11` Zod component schemas. `apps/api/test/mcp-cursor-and-openapi-contract-live-pg.test.mjs` adds live PostgreSQL 18 contract checks on pipeline and stage CRUD and delete plus `18` routes.
3. **Runtime response schema validation on core founder and contract-tested endpoints:** `apps/api/test/rest-idempotency-and-openapi-live-pg.test.mjs` validates live responses on core founder endpoints (`POST /v1/import/migrate`, `POST /v1/objects/{slug}/records`, `GET /v1/pipelines/board`, `GET /v1/ops/delivery-health`, `GET /v1/warrants/pending`, and `POST /v1/gtm/capture`) alongside the contract-tested endpoints in `apps/api/test/mcp-cursor-and-openapi-contract-live-pg.test.mjs`. Generic object envelopes and runtime query-parameter spying across every secondary route are not all covered yet.

### Live third-party provider verification gate

Automated CI tests run against real PostgreSQL 18, real loopback HTTP, and real headless Chromium (`playwright-core`) with deterministic local provider adapters. End-to-end verification against real Google (Gmail and Google Calendar), Microsoft 365 (Graph Mail and Calendar), Apollo, Slack, Resend, and AWS SES accounts requires operator credentials and remains a mandatory pre-deployment gate tracked in [OSS-RELEASE-CHECKLIST.md](OSS-RELEASE-CHECKLIST.md).

### Benchmark scale boundaries

Published measurements in [BENCHMARKS.md](BENCHMARKS.md) test single-host workspaces up to `5,000` companies, `2,000` people, `600` deals, and `15` activities with warm PostgreSQL buffers. `GET /v1/pipelines/board` returns the full board payload without per-stage pagination and gets slower as open deal counts grow. Workloads at `50,000` companies, `250,000` contacts, and `1,000,000` activities have not been benchmarked yet.

### Large core source files

Core route and repository modules (`apps/api/src/app.ts` at `13,675` lines, `packages/db/src/repository.ts` at `6,590` lines, and `packages/db/src/phase4.ts` at `3,582` lines) remain large. Wave 6 extracted deal stages, email suppressions, canonical money, cadence proposal decisions, and REST idempotency reconciliation into focused modules documented in [ARCHITECTURE.md](ARCHITECTURE.md), and further modularization of legacy routes remains ongoing contributor work.

## Upgrade and schema compatibility policy

Archway CRM maintains strict forward-only schema integrity in PostgreSQL 18:

1. **Forward-only numbered SQL migrations (`0001` through `0036`).** Every schema change lands as a new contiguous file under `sql/NNNN_<name>.sql`. Historical migrations listed in [sql/frozen-migrations.json](../sql/frozen-migrations.json) are immutable. `applyCrmMigrations()` verifies recorded SHA-256 checksums in `public.crm_schema_migrations` under a PostgreSQL session advisory lock and refuses to run if any historical file changed, disappeared, or appeared out of order.
2. **Backup and restore verification before every upgrade.** Stop `crm-worker` and automated outbound senders, capture a logical backup with [deploy/single-host/backup.sh](../deploy/single-host/backup.sh), apply migrations with `archway-crm migrate`, and verify restored copies with [deploy/single-host/verify-restore.sql](../deploy/single-host/verify-restore.sql) (`CRM_RESTORE_READY`) and the exact 36-file migration manifest digest in [deploy/DEPLOY.md](../deploy/DEPLOY.md#verify-migration-history-before-promotion).
3. **No automated down-migrations.** Rolling back a schema release requires restoring the pre-upgrade PostgreSQL backup and pinning `crm-api`, `crm-worker`, `crm-app`, and `crm-portals` to the matching container tag.
4. **Semantic versioning policy.** Patch releases (`2.7.x`) ship bug fixes and backward-compatible additive changes. Minor releases (`2.x.0`) may add forward-only SQL migrations, optional fields, and new MCP tools while preserving documented `/v1` contracts. Breaking API, auth, or default-behavior changes are documented with explicit upgrade and rollback instructions in [CHANGELOG.md](../CHANGELOG.md).

## Running Archway CRM independently

Archway CRM runs its entire core CRM stack on **PostgreSQL 18 alone**, with zero dependency on other Archway services (`archway-flows`, `archway-connections`, `archway-campaigns`, `archway-helpdesk`, `archway-console`, or an external Action Ledger).

Every standalone component works out of the box after `./deploy/single-host/up.sh`:

- **Control plane API (`apps/api`, port `4201`):** Serves the REST `/v1` API, OpenAPI 3.1 explorer (`/v1/docs`), Rust/WASM query compiler (`crates/crm-kernel`), standalone email and password sign-in (`crm_local_users`), single-use local PostgreSQL approval warrants (`PostgresLocalActionLedger` in `crm_local_warrants`), and the 94-tool MCP `2025-06-18` server (`/v1/mcp`). It also runs 5-second outbox recovery timers (`crm_buyer_effect_outbox`, plus `crm_connections_outbox` when `ARCHWAY_CONNECTIONS_URL` is configured outside shadow mode) and on-demand semantic embedding reindexing (`POST /v1/search/embeddings/reindex`).
- **Background worker (`packages/workers`):** Polls PostgreSQL directly for mailbox sync sweeps, cadence ticks, webhook retries, rotting deal escalations, expired snoozed inbox thread reopening, queued playbook drains, and auto-capture scans. No Redis, Kafka, or Temporal service is required.
- **Operator web app (`apps/app`, port `3020`):** Runs the Next.js 16 workspace (`/sign-in`, `/today`, `/pipeline`, `/inbox`, `/directory/[slug]`, `/records/[slug]/[id]`, `/ask`, `/reports`, `/catalog`, and `/governance`).
- **Buyer portals (`apps/portals`, port `4321`):** Runs Astro 5 public quote rooms (`/q/[token]`), lead forms (`/apply/[token]`), booking pages (`/book/[token]`), and pricing estimators (`/estimate/[token]`).
- **Clients and SDKs:** `packages/cli` (`archway-crm` and `mcp-stdio`), `packages/sdk` (`@archwayai/crm-sdk`), `packages/sdk-python` (`archway-crm`), and `apps/extension` (Manifest V3 Chromium Clipper) talk directly to `apps/api`.

Optional external integrations stay inactive unless you explicitly configure them:

- Leave `ARCHWAY_CONSOLE_*` unset to use standalone local authentication at `/sign-in`.
- Leave `ARCHWAY_ACTION_LEDGER_URL` unset to use standalone local PostgreSQL warrants at `/governance?warrant=<actionId>` and `/governance?proposal=<id>`.
- Leave `ARCHWAY_CONNECTIONS_URL` unset to disable outbound event delivery to `archway-connections`.
- Omit `--profile temporal` in Docker Compose to run without Temporal.
