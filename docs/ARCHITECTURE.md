# Contributor architecture map

This reference maps workspace packages, business capability ownership, PostgreSQL 18 invariants, and verified engineering counts for Archway CRM. Use it to find where a behavior lives before editing code.

## System topology

Archway CRM runs its entire control plane and background coordination on PostgreSQL 18 alone. Redis, Kafka, and Temporal are not required.

```mermaid
flowchart LR
  APP["Operator App (Next.js 16, :3020)"] --> API["Control Plane API (Hono, :4201)"]
  PORTALS["Buyer Portals (Astro 5, :4321)"] --> API
  AGENTS["AI Agents, CLI, Extension, and SDKs (/v1/mcp)"] --> API
  API --> KERNEL["crm-kernel (Rust / WASM)"]
  API --> PG[("PostgreSQL 18 (103 FORCE RLS tables)")]
  API --> LEDGER["Approval Gate (Local PG or Action Ledger)"]
  WORKER["Background Worker (PostgreSQL polling)"] --> PG
  WORKER --> MAIL["Mail and Calendar (Gmail, M365, IMAP, Resend, SES)"]
  PG -.-> EXPORT["NDJSON Snapshots (DuckDB / Parquet)"]
```

## Workspace package layout

The monorepo is a pnpm workspace with one Rust crate, twelve packages, four apps, one Cloudflare Worker, and one verified agent pack.

| Path | Responsibility |
| --- | --- |
| `crates/crm-kernel` | Compiles record-view Filter ASTs to parameterized PostgreSQL SQL with canonical `NULLS LAST` keyset cursors. Evaluates Stage-Gate Blueprints, formulas, dedupe scores, relationship warmth, RFC 8785 digests, and raw-secret scans. |
| `packages/kernel-wasm` | Loads the WebAssembly build of `crm-kernel` in Node and browsers. Builds `packages/kernel-wasm/dist/crm_kernel.wasm` via `node ./scripts/build.mjs --if-missing` using local `cargo` or Docker. |
| `packages/contracts` | Holds Zod schemas, canonical ISO-4217 minor-unit money parsing and formatting, authoritative quote pricing (`quote-pricing.ts`), strict RFC-4180 CSV parsing, incumbent CRM importers with currency conflict quarantine, natural-language filter parsing, signed portal tokens, multi-page Latin/WinAnsi quote PDF rendering, and OIDC JWT verification. |
| `packages/db` | Owns PostgreSQL 18 pooling (`withOrgTx`, `withOrgRead`), migration runner (`applyCrmMigrations`), role assertion (`assertNonPrivilegedRuntimeRole`), and repositories across core records, deals (`won_at`), quotes, suppressions, atomic import chunks (`crm_import_manifest_chunks`), idempotency, outboxes, and ops health. |
| `packages/config` | Plans and applies `archway.crm.config.v1` starter packs (`packs/*.crm.json`) with `$secretRef` validation. |
| `packages/mail` | Implements Gmail, Microsoft 365, IMAP/SMTP, and Cloudflare BCC mail adapters, Google Calendar and Microsoft Graph calendar adapters (`calendarEventUrl` vs `meetingJoinUrl`), OAuth PKCE and AES-256-GCM token sealing, scope validation, and Resend and AWS SES SigV4 transactional transports (`supportsProviderIdempotency`). |
| `packages/mcp` | Serves the 94-tool MCP `2025-06-18` JSON-RPC 2.0 server with `94/94` Zod-derived schemas (`isZodDerivedMcpInputSchema`) and plain JSON object `structuredContent` envelopes, `PostgresLocalActionLedger` (`crm_local_warrants`), and Action Ledger v2 client. |
| `packages/workers` | Runs the PostgreSQL-polling background worker loop, OAuth token broker, mailbox sync sweeps, cadence advancement, atomic chunked CSV manifest execution, Apollo confidence-gated enrichment waterfalls, Slack connector, Ask engine, embeddings, and relationship scoring. |
| `packages/cli` | Ships the `archway-crm` CLI (`migrate`, `seed`, `import`, `validate`, `plan`, `apply`, `export`, `query`, `ask`, `fs`, `pipelines`, `gtm`, `eval`, `mcp-stdio`). Defaults to `http://127.0.0.1:4201`. |
| `packages/sdk` | Exports `@archwayai/crm-sdk`, the typed TypeScript client with `Idempotency-Key` retries, keyset cursor pagination (`iterateRecords`), agent budget helpers, and HMAC-SHA256 webhook verification. |
| `packages/sdk-python` | Exports the zero-dependency Python 3.10+ `archway-crm` SDK covering core, cursor pagination (`iter_records`), v2.4, v2.5 multi-pipeline, and GTM Command Center routes. |
| `packages/semantic-layer` | Exports the `crm_revenue` metric group, integer-cents Pipeline Waterfall analytics, and DuckDB-compatible rollup SQL. |
| `packages/flow-extension` | Ships the workflow extension manifest and three starter automation templates for `archway-flows`. |
| `apps/api` | Serves the Hono control plane API on port `4201`, OpenAPI 3.1 spec (`/v1/openapi.json`), `/v1/mcp`, standalone auth, REST idempotency, delivery health (buyer outbox and quote recovery), and outbox recovery loops. |
| `apps/app` | Serves the Next.js 16 operator workspace on port `3020` (`/sign-in`, `/today`, `/pipeline`, `/inbox`, `/directory/[slug]`, `/records/[slug]/[id]`, `/ask`, `/reports`, `/catalog`, `/governance`). |
| `apps/portals` | Serves the standalone Astro 5 buyer portals on port `4321` (`/q/[token]`, `/apply/[token]`, `/book/[token]`, `/estimate/[token]`) with full UTF-8 HTML rendering. |
| `apps/extension` | Builds and packages the zero-dependency Apache-2.0 Manifest V3 Chromium Browser Clipper saving over `/v1/mcp` (`crm_clip_upsert`). |
| `workers/bcc-router` | Cloudflare Worker that forwards signed BCC mail with decoded MIME content from Cloudflare Email Routing to `/v1/mail/inbound/bcc`. |
| `agent-pack` | Bundles hash-verified `AGENTS.md`, `permissions.json`, `mcp.json`, `config.json`, and `archway.manifest.json`. |

## Business capability ownership map

Use this table to locate the authoritative module for each domain capability. Add new business rules to the owning capability module rather than growing monolithic route or repository files.

| Capability | Authoritative files | Key contracts and invariants |
| --- | --- | --- |
| Canonical deal stages, `won_at` UTC forecast anchoring, and stage age | `packages/db/src/deal-stage.ts`, `packages/db/src/revenue.ts`, `sql/0035_data_integrity_suppressions_and_import_manifests.sql`, `sql/0037_atomic_import_chunks_won_at_and_quote_delivery.sql` | `resolveCanonicalDealStageTx` and `deriveCanonicalForecastCategory` derive omitted probabilities from active pipeline stages, reset `forecast_category` when deals reopen or transfer pipelines, refresh `stage_entered_at` on stage changes, and reject invalid `(pipeline_slug, stage_slug)` pairs (`crm_deals_validate_pipeline_stage`). `getQuarterlyForecast` anchors booked won revenue to `crm_deals.won_at` in UTC so unrelated edits and non-UTC session timezones never shift historical quarters. |
| Canonical ISO-4217 money, browser CSV normalization, and strict RFC-4180 CSV | `packages/contracts/src/money.ts`, `packages/contracts/src/csv.ts`, `packages/contracts/src/importers.ts`, `apps/app/src/lib/csv-import.ts`, `apps/app/src/components/CsvImportWizardDialog.tsx`, `packages/db/src/revenue.ts`, `apps/app/src/lib/format.ts`, `apps/portals/src/lib/portal-client.ts`, `packages/mail/src/quote-email.ts`, `packages/contracts/src/quote-pdf.ts`, `apps/api/src/routes-export.ts` | Single canonical ISO-4217 minor-unit model (`0`-, `2`-, and `3`-decimal `BigInt` scaling). Browser CSV wizard preserves raw `amount` on currency-omitted deal updates so the server resolves existing currency before scaling. Incumbent migrations recognize vendor internal currency headers (`deal_currency_code`, `CurrencyIsoCode`) and quarantine `CURRENCY_CONFLICT` or `UNRECOGNIZED_CURRENCY_COLUMN`. Rejects currency-only changes on non-zero amounts (`CURRENCY_CHANGE_REQUIRES_AMOUNT`) and malformed RFC-4180 CSV rows (`"Quoted"junk`). |
| Multi-column email identities, secondary-email opt-out resolution, and durable suppressions | `packages/contracts/src/importers.ts`, `apps/app/src/lib/csv-import.ts`, `packages/db/src/suppressions.ts`, `packages/db/src/phase2.ts`, `packages/workers/src/reply-intent.ts`, `packages/db/src/repository.ts`, `packages/workers/src/index.ts`, `packages/db/src/withdraw-consent.ts`, `sql/0035_data_integrity_suppressions_and_import_manifests.sql` | Extracts all addresses across primary, secondary, numbered, and delimited CSV email fields in both browser and server importers, requiring confirmation before skipping email-bearing columns. `crm_email_suppressions` (`no_delete_tables`) and `crm_contact_email_identities` resolve secondary-email inbound unsubscribes (`crm_consent_optout_enforced`), suppress unresolved opt-out senders immediately (`crm_consent_address_suppressed_only`), queue ambiguous senders (`crm_consent_optout_ambiguous`), and scan legacy `custom_fields` email keys until audited `reconsentEmailSuppression`. |
| Authoritative quote pricing, terminal lifecycle guards, atomic multi-signer acceptance, and PDFs | `packages/contracts/src/quote-pricing.ts`, `apps/app/src/components/CpqQuoteBuilder.tsx`, `apps/app/src/components/CatalogSettingsView.tsx`, `packages/db/src/phase2.ts`, `packages/db/src/v18-deal-room.ts`, `apps/portals/src/lib/buyer-states.ts`, `packages/contracts/src/quote-pdf.ts` | Single currency-aware pricing engine (`half_up_converted_unit_v1`) ensures preview total equals persisted `createQuote` total. `draft` and `pending_approval` open read-only buyer previews and reject signing (`409 QUOTE_NOT_ISSUED`). `createQuote` defaults to `sync_to_deal: false`. Accepting a quote supersedes open siblings while preserving expired versions, and declining a terminal quote fails with `409 QUOTE_ALREADY_TERMINAL`. Final signature, acceptance, deal win with `won_at`, and outbox enqueue commit atomically. PDFs emit `X-Quote-PDF-Charset` and `X-Quote-PDF-Unsupported-Glyphs` alongside full UTF-8 HTML rooms. |
| Atomic resumable chunked import manifests | `packages/db/src/repository.ts`, `packages/workers/src/index.ts`, `sql/0035_data_integrity_suppressions_and_import_manifests.sql`, `sql/0037_atomic_import_chunks_won_at_and_quote_delivery.sql` | `crm_import_manifest_chunks` (`no_delete_tables`) wraps bulk record writes, `crm_import_manifest_rows` dispositions, and chunk commits in one PostgreSQL transaction per chunk. Rolls back zero partial rows on crash, prevents duplicate inserts under concurrent resume, fails closed with `409 IMPORT_MANIFEST_MISMATCH` on mismatched payloads, and requires `unconfirmed === 0` and `balanced === true` (`409 IMPORT_RECONCILIATION_UNBALANCED`). |
| OAuth scopes, privacy tiers, mail, and calendar adapters | `packages/mail/src/oauth.ts`, `packages/mail/src/lane1.ts`, `packages/mail/src/calendar.ts`, `apps/api/src/buyer-messages.ts`, `packages/workers/src/oauth-broker.ts` | Microsoft 365 requests `Mail.ReadWrite` and `Mail.Send`, selects `internetMessageHeaders` on Graph delta sync, and fails closed with `MAILBOX_INSUFFICIENT_SCOPE`. OAuth onboarding chooses `privacy_tier` (`subject_and_metadata` default, `full_content`, or `metadata_only`). Calendar adapters keep `calendarEventUrl` (`htmlLink` or `webLink`) separate from `meetingJoinUrl` (`hangoutLink` or `onlineMeeting.joinUrl`) when Meet or Teams provisioning is pending. |
| Cadence governance decisions and warrants | `apps/api/src/cadence-proposal-decide.ts`, `packages/workers/src/index.ts`, `packages/mcp/src/local-ledger.ts`, `apps/app/src/components/CadenceApprovalPanel.tsx`, `sql/0036_cadence_governance_and_idempotency_hardening.sql` | Agent-originated enrollments persist `origin_actor_type = 'agent'` and force `requires_approval = true` server-side. System-only `cadence_send` proposals deduplicate via `crm_agent_proposals_pending_cadence_step_uidx`, reject agent approval attempts (`403 AGENT_APPROVAL_FORBIDDEN`), recheck live recipient, mailbox, consent, and step targets, and mint a single-use `crm.cadence.send` warrant before dispatch. |
| Composer idempotency, REST reconciliation, and provider-aware delivery recovery | `apps/app/src/lib/composer-idempotency.ts`, `apps/api/src/idempotency-reconcile.ts`, `packages/db/src/idempotency.ts`, `packages/mail/src/index.ts`, `apps/api/src/buyer-effects.ts`, `apps/api/src/routes-ops-health.ts`, `packages/db/src/outbound-intents.ts`, `packages/db/src/mailbox-daily-caps.ts`, `packages/db/src/buyer-outbox.ts`, `packages/db/src/ops-health.ts`, `sql/0037_atomic_import_chunks_won_at_and_quote_delivery.sql` | First-party composers retain a stable client `Idempotency-Key` across retries. Stale REST claims reconcile via `rest_idempotency_key` or `crm_outbound_mail_intents` before reclaim, with non-reclaimable `receipt_uncertain` (`409 IDEMPOTENCY_RECEIPT_UNCERTAIN`). For non-idempotent transports (`supportsProviderIdempotency: false`, such as AWS SES), both `crm_buyer_effect_outbox` and initial quote proposals persist pre-send `mail_attempt_started`, fail closed (`DELIVERY_UNCERTAIN` or `delivery_status = 'delivery_uncertain'` blocking blind retry with `409 QUOTE_DELIVERY_UNCERTAIN`), and expose admin-only `confirm-sent` and `release-for-retry` recovery on `/governance`. |
| Apollo identity confidence and Slack card updates | `packages/db/src/apollo-prospects.ts`, `packages/workers/src/enrichment-providers.ts`, `packages/workers/src/slack-connector.ts`, `apps/api/src/slack-decision.ts`, `apps/api/src/routes-v24.ts` | Single and bulk Apollo enrichment classify matches into `verified`, `probable`, `low_confidence`, `conflicting`, and `unresolved`, remove unsafe positional-only bulk fallback, and leave known contact fields untouched on weak or conflicting responses. Slack approval callbacks verify `X-Slack-Signature` fail-closed and post decision updates only to validated `https://hooks.slack.com/` `response_url` endpoints. |
| Zod-derived MCP `2025-06-18` server | `packages/mcp/src/schema.ts`, `packages/mcp/src/index.ts`, `packages/mcp/src/v24-tools.ts`, `packages/mcp/src/v25-pipeline-tools.ts` | Generates input schemas for all `94/94` MCP tools directly from runtime Zod validators (`isZodDerivedMcpInputSchema`) and wraps every tool response in a plain JSON object `structuredContent` matching `JSON.parse(content[0].text)`. Enforces exact-name `allowed_tools` allowlists, keyset cursor pagination on `crm_query_records`, and PostgreSQL hourly mutation budgets (`crm_agent_mutation_budgets`). |
| OpenAPI 3.1 contract | `apps/api/src/openapi.ts`, `apps/api/test/rest-idempotency-and-openapi-live-pg.test.mjs`, `apps/api/test/openapi-parameter-parity.test.mjs`, `apps/api/test/mcp-cursor-and-openapi-contract-live-pg.test.mjs`, `apps/api/test/openapi-strict-response-contracts.test.mjs` | Verifies three tiers across `313` paths, `376` total operations (`370` `/v1` operations), and `408` component schemas (`103` forced-RLS tables across `38` migrations in summary). Tier 1 checks route coverage and path-parameter parity for all `370` `/v1` operations plus typed request bodies. Tier 2 spies runtime query and path parameters on `32` probed operations (`31` paths) and `11` Zod schemas plus live PostgreSQL 18 checks on `18` routes and pipeline CRUD/delete. Tier 3 enforces `254` strict multi-key top-level response schemas out of `354` `/v1` JSON 2xx schemas (`1` JSON-RPC `McpRpcResponse`, `99` secondary operations requiring only `ok`, including `3` using `OkEnvelope`) alongside raw-document schemas on `/v1/openapi.json`, `/v1/agent-card.json`, `/.well-known/agent-card.json`, and `/v1/extensions/manifest`. |

### Large-module decomposition note

Five legacy or verification files remain large (measured on this branch in [RELEASE-EVIDENCE.json](RELEASE-EVIDENCE.json)) and are being decomposed incrementally by business capability:

- `apps/api/src/app.ts` (`14,050` lines)
- `scripts/verify-founder-journey.mjs` (`12,186` lines)
- `packages/db/src/repository.ts` (`7,786` lines)
- `apps/app/src/app/api/crm/[...path]/route.ts` (`4,265` lines)
- `packages/db/src/phase4.ts` (`4,184` lines)

When modifying one of these domains, extract pure domain logic and transaction helpers into focused capability modules (following `quote-pricing.ts`, `proposal-executor.ts`, `deal-stage.ts`, `suppressions.ts`, `buyer-states.ts`, `composer-idempotency.ts`, `cadence-proposal-decide.ts`, and `idempotency-reconcile.ts`) rather than adding parallel logic inside monolithic handlers.

## Database invariants summary

Full database design details live in [database.md](database.md). The structural guarantees enforced in CI and at runtime are:

- **Forward-only SQL migrations.** `38` contiguous numbered files (`sql/0001_init.sql` through `sql/0038_proposal_kinds_lifecycle_and_ask_idempotency.sql`). Migrations `0001` through `0028` are checksum-pinned in [sql/frozen-migrations.json](../sql/frozen-migrations.json). The verified 38-file manifest SHA-256 digest is `9e16af7a4d8767a685488ec0b24419442a23d5ddbddc79b8e1c8cacc96902a2b` (reproduce with `LC_ALL=C shasum -a 256 sql/[0-9][0-9][0-9][0-9]_*.sql | shasum -a 256`).
- **Tenant isolation.** All `103` tenant `crm_*` tables (`104` total `public` tables including admin-only `crm_schema_migrations`, with `104` `COMMENT ON TABLE` descriptions) enforce `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` via `(SELECT public.archway_org_id())` for PostgreSQL 18 `InitPlan` hoisting.
- **Least-privilege runtime role.** `crm-api` and `crm-worker` run as `crm_app` (`NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`) and refuse startup under superuser or `BYPASSRLS` roles. `crm_audit_events` and `crm_config_revisions` are append-only (`SELECT, INSERT` plus immutability triggers). `crm_outbound_mail_intents`, `crm_mailbox_daily_sends`, `crm_email_suppressions`, and `crm_import_manifest_chunks` prohibit `DELETE` (`no_delete_tables` in [sql/setup-app-role.sql](../sql/setup-app-role.sql)).
- **Deterministic catalog snapshots.** [sql/schema.sql](../sql/schema.sql) (`pnpm db:schema:check`) and [sql/privileges.json](../sql/privileges.json) (`pnpm db:privileges:check` and `pnpm db:privileges:provision`) fail CI on any schema, comment, trigger, or grant drift.
- **Zero runtime DDL.** Custom objects store JSONB values in `crm_custom_records` plus typed projections in `crm_field_index`, keeping `pg_catalog` constant size (`O(1)`).
- **Single-Postgres coordination.** Idempotency receipts, hourly agent mutation budgets, outbound mail intents, daily send caps, cadence dispatch claims, buyer-effect outbox, atomic import manifests and chunks, and local approval warrants all live in PostgreSQL 18.

## Engineering inventory

Every count below is measured directly from the repository at `v2.7.0` (Wave 9) and locked into [RELEASE-EVIDENCE.json](RELEASE-EVIDENCE.json) (`pnpm run evidence:check`).

| Component | Measured count | How to reproduce |
| --- | --- | --- |
| SQL migrations | `38` (`0001` through `0038`) | `ls -1 sql/[0-9][0-9][0-9][0-9]_*.sql \| wc -l` |
| Migration manifest SHA-256 | `9e16af7a4d8767a685488ec0b24419442a23d5ddbddc79b8e1c8cacc96902a2b` | `LC_ALL=C shasum -a 256 sql/[0-9][0-9][0-9][0-9]_*.sql \| shasum -a 256` |
| `FORCE ROW LEVEL SECURITY` tables | `103` tenant tables (`104` `public` tables) | `rg -c 'FORCE ROW LEVEL SECURITY' sql/schema.sql` |
| OpenAPI 3.1 paths and operations | `313` paths, `376` total ops, `370` `/v1` ops, `408` component schemas (`254` strict multi-key `/v1` JSON 2xx response schemas out of `354` JSON 2xx schemas) | `pnpm run evidence:check` (invokes `buildCrmOpenApiSpec('https://api.crm.archwayai.com')` from `apps/api/dist/openapi.js`) |
| OpenAPI 3.1 serialized size | `45,797` bytes gzipped (`395,448` raw) hosted; `45,775` bytes gzipped (`395,376` raw) local (`http://127.0.0.1:4201`) | `zlib.gzipSync(Buffer.from(JSON.stringify(buildCrmOpenApiSpec(url)))).length` |
| MCP `2025-06-18` catalog | `94` tools (`41` read-only, `53` read-write, `94/94` Zod-derived with object `structuredContent`), `9` warrant-annotated tools, `6` `crm://*` resources, `4` prompts | `node -e "const { CRM_MCP_TOOLS } = require('./packages/mcp/dist/index.js'); console.log(CRM_MCP_TOOLS.length)"` |
| Bundled CSV fixtures | `18` CRM sample CSVs across `6` sources (`generic`, `hubspot`, `salesforce`, `folk`, `attio`, `apollo`) plus `1` Incoming Leads sample | Inspect `SAMPLE_CSV_BY_OBJECT` and `SAMPLE_CSV_BY_SOURCE` in `apps/app/src/lib/csv-import.ts` |
| Live PostgreSQL 18 acceptance suite | `56` founder journeys (`12,186` lines, including `pg_dump` and `psql` restore and incremental `0001..0030` to `0038` upgrade verification) | `CRM_TEST_DATABASE_URL="$POSTGRES_ADMIN_URL" pnpm run verify:founder` |
| Production-backed Chromium E2E suite | `13` end-to-end flows (`3,385` lines, including Flow 12 continuous golden-path lineage and restore reconciliation and Flow 13 JPY buyer-room protection, mixed SaaS portal, and Ask `stage_move` approval) across `apps/app` and `apps/portals` via Apache-2.0 `playwright-core` | `CRM_TEST_DATABASE_URL="$POSTGRES_ADMIN_URL" CRM_REQUIRE_BROWSER=1 pnpm run verify:ui:prod` |
| Static invariants and AST checks | Workspace invariants (`check` including `evidence:check`, `check:test`) plus 3 AST checks (`test:db-loop-ratchet`, `test:source-grep-ratchet`, `test:canonical-helpers-ratchet`) | `pnpm run verify:release` (runs all 7 fail-closed gates) |

## Estate scope boundaries

Archway CRM owns B2B sales CRM records, pipelines, quoting, buyer deal rooms, rep inbox and calendar sync, and governed sales agent execution. Four adjacent capabilities stay in separate repositories and must not be duplicated here:

- DAG workflow engines belong in `archway-flows`.
- B2C customer data platforms belong in `archway-connections`.
- Bulk marketing email campaigns belong in `archway-campaigns`.
- Customer support ticket SLA desks belong in `archway-helpdesk`.
