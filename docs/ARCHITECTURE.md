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
  API --> PG[("PostgreSQL 18 (102 FORCE RLS tables)")]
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
| `packages/contracts` | Holds Zod schemas, canonical ISO-4217 minor-unit money parsing and formatting, strict RFC-4180 CSV parsing, incumbent CRM importers, natural-language filter parsing, signed portal tokens, multi-page Latin/WinAnsi quote PDF rendering (emitting `X-Quote-PDF-Charset` and `X-Quote-PDF-Unsupported-Glyphs` headers), and OIDC JWT verification. |
| `packages/db` | Owns PostgreSQL 18 pooling (`withOrgTx`, `withOrgRead`), migration runner (`applyCrmMigrations`), role assertion (`assertNonPrivilegedRuntimeRole`), and repositories across core records, deals, quotes, suppressions, manifests, idempotency, outboxes, and ops health. |
| `packages/config` | Plans and applies `archway.crm.config.v1` starter packs (`packs/*.crm.json`) with `$secretRef` validation. |
| `packages/mail` | Implements Gmail, Microsoft 365, IMAP/SMTP, and Cloudflare BCC mail adapters, Google Calendar and Microsoft Graph calendar adapters (`calendarEventUrl` vs `meetingJoinUrl`), OAuth PKCE and AES-256-GCM token sealing, scope validation, and Resend and AWS SES SigV4 transactional transports (`supportsProviderIdempotency`). |
| `packages/mcp` | Serves the 94-tool MCP `2025-06-18` JSON-RPC 2.0 server, Zod-to-JSON-Schema generator, `PostgresLocalActionLedger` (`crm_local_warrants`), and Action Ledger v2 client. |
| `packages/workers` | Runs the PostgreSQL-polling background worker loop, OAuth token broker, mailbox sync sweeps, cadence advancement, chunked CSV manifest execution, enrichment waterfalls, Slack connector, Ask engine, embeddings, and relationship scoring. |
| `packages/cli` | Ships the `archway-crm` CLI (`migrate`, `seed`, `import`, `validate`, `plan`, `apply`, `export`, `query`, `ask`, `fs`, `pipelines`, `gtm`, `eval`, `mcp-stdio`). Defaults to `http://127.0.0.1:4201`. |
| `packages/sdk` | Exports `@archwayai/crm-sdk`, the typed TypeScript client with `Idempotency-Key` retries, agent budget helpers, and HMAC-SHA256 webhook verification. |
| `packages/sdk-python` | Exports the zero-dependency Python 3.10+ `archway-crm` SDK covering core, v2.4, v2.5 multi-pipeline, and GTM Command Center routes. |
| `packages/semantic-layer` | Exports the `crm_revenue` metric group, integer-cents Pipeline Waterfall analytics, and DuckDB-compatible rollup SQL. |
| `packages/flow-extension` | Ships the workflow extension manifest and three starter automation templates for `archway-flows`. |
| `apps/api` | Serves the Hono control plane API on port `4201`, OpenAPI 3.1 spec (`/v1/openapi.json`), `/v1/mcp`, standalone auth, REST idempotency, delivery health, and outbox recovery loops. |
| `apps/app` | Serves the Next.js 16 operator workspace on port `3020` (`/sign-in`, `/today`, `/pipeline`, `/inbox`, `/directory/[slug]`, `/records/[slug]/[id]`, `/ask`, `/reports`, `/catalog`, `/governance`). |
| `apps/portals` | Serves the standalone Astro 5 buyer portals on port `4321` (`/q/[token]`, `/apply/[token]`, `/book/[token]`, `/estimate/[token]`) with full UTF-8 HTML rendering. |
| `apps/extension` | Builds and packages the zero-dependency Apache-2.0 Manifest V3 Chromium Browser Clipper saving over `/v1/mcp` (`crm_clip_upsert`). |
| `workers/bcc-router` | Cloudflare Worker that forwards signed BCC mail with decoded MIME content from Cloudflare Email Routing to `/v1/mail/inbound/bcc`. |
| `agent-pack` | Bundles hash-verified `AGENTS.md`, `permissions.json`, `mcp.json`, `config.json`, and `archway.manifest.json`. |

## Business capability ownership map

Use this table to locate the authoritative module for each domain capability. Add new business rules to the owning capability module rather than growing monolithic route or repository files.

| Capability | Authoritative files | Key contracts and invariants |
| --- | --- | --- |
| Canonical deal stages, forecast resets, and stage age | `packages/db/src/deal-stage.ts`, `packages/db/src/revenue.ts`, `sql/0035_data_integrity_suppressions_and_import_manifests.sql` | `resolveCanonicalDealStageTx` and `deriveCanonicalForecastCategory` derive omitted probabilities from active pipeline stages, reset `forecast_category` when deals reopen or transfer pipelines, refresh `stage_entered_at` on incumbent stage changes, and reject invalid `(pipeline_slug, stage_slug)` pairs (enforced by database trigger `crm_deals_validate_pipeline_stage`). `getQuarterlyForecast` derives realized won revenue strictly from `status === 'won'`. |
| Canonical ISO-4217 money and strict RFC-4180 CSV | `packages/contracts/src/money.ts`, `packages/contracts/src/csv.ts`, `packages/contracts/src/importers.ts`, `packages/db/src/revenue.ts`, `apps/app/src/lib/format.ts`, `apps/portals/src/lib/portal-client.ts`, `packages/mail/src/quote-email.ts`, `packages/contracts/src/quote-pdf.ts`, `apps/api/src/routes-export.ts` | Single canonical ISO-4217 minor-unit model (`0`-, `2`-, and `3`-decimal `BigInt` scaling) across import, partial re-import without a currency column, repeated vendor-ID merge, UI dialogs, directories, filters, FX conversion, quote emails, PDFs, and display exports. Rejects currency-only changes on non-zero amounts (`CURRENCY_CHANGE_REQUIRES_AMOUNT`), currency conflicts, and malformed RFC-4180 CSV rows (`"Quoted"junk`). |
| Multi-column email identities and durable suppressions | `packages/contracts/src/importers.ts`, `packages/db/src/suppressions.ts`, `packages/db/src/phase2.ts`, `packages/db/src/repository.ts`, `packages/workers/src/index.ts`, `packages/db/src/withdraw-consent.ts`, `sql/0035_data_integrity_suppressions_and_import_manifests.sql` | Extracts all addresses across `Email`, `Additional email addresses`, `Work Email`, `Personal Email`, `Secondary Email`, `Other Email`, `Emails`, and numbered email columns (`Email 1` through `Email 3` and higher). `crm_email_suppressions` (`no_delete_tables`) and `crm_contact_email_identities` enforce opt-outs and hard bounces across primary, secondary, historical, archived, and legacy `custom_fields` email keys (including standalone JSONB email objects) across mailbox sends, cadences, CDP sync, proposals, and re-consent until audited `reconsentEmailSuppression` (PRs `#102`, `#105`). |
| Quote lifecycle, atomic multi-signer acceptance, and PDFs | `packages/db/src/phase2.ts`, `packages/db/src/v18-deal-room.ts`, `apps/portals/src/lib/buyer-states.ts`, `packages/contracts/src/quote-pdf.ts` | Enforces one explicit lifecycle: `draft` and `pending_approval` open read-only buyer previews and reject signing with `409 QUOTE_NOT_ISSUED`; `createQuote` defaults to `sync_to_deal: false`; only issued `sent` quotes may be signed. Final signature, acceptance, deal win, and outbox enqueue commit in one transaction with `reconcileFullySignedQuote` repair. PDFs render Latin/WinAnsi with `X-Quote-PDF-Charset` and `X-Quote-PDF-Unsupported-Glyphs` headers alongside full UTF-8 HTML rooms. |
| Resumable chunked import manifests | `packages/db/src/repository.ts`, `packages/workers/src/index.ts`, `sql/0035_data_integrity_suppressions_and_import_manifests.sql` | `crm_import_manifests` tracks `file_sha256`, column mapping, chunk size, and committed chunk indices. `crm_import_manifest_rows` stores an untruncated per-row reconciliation ledger keyed by physical `source_row_number`. Resuming with mismatched content, mapping, or chunk size fails closed with `409 IMPORT_MANIFEST_MISMATCH`. |
| OAuth scopes, privacy tiers, mail, and calendar adapters | `packages/mail/src/oauth.ts`, `packages/mail/src/lane1.ts`, `packages/mail/src/calendar.ts`, `apps/api/src/buyer-messages.ts`, `packages/workers/src/oauth-broker.ts` | Microsoft 365 requests `Mail.ReadWrite` and `Mail.Send`, selects `internetMessageHeaders` on Graph delta sync, and fails closed with `MAILBOX_INSUFFICIENT_SCOPE`. OAuth onboarding chooses `privacy_tier` (`subject_and_metadata` default, `full_content`, or `metadata_only`). Calendar adapters keep `calendarEventUrl` (`htmlLink` or `webLink`) separate from `meetingJoinUrl` (`hangoutLink` or `onlineMeeting.joinUrl`) when Meet or Teams provisioning is pending. |
| Cadence governance decisions and warrants | `apps/api/src/cadence-proposal-decide.ts`, `packages/workers/src/index.ts`, `packages/mcp/src/local-ledger.ts`, `apps/app/src/components/CadenceApprovalPanel.tsx`, `sql/0036_cadence_governance_and_idempotency_hardening.sql` | Agent-originated enrollments persist `origin_actor_type = 'agent'` and force `requires_approval = true` server-side. System-only `cadence_send` proposals deduplicate via `crm_agent_proposals_pending_cadence_step_uidx`, reject agent approval attempts (`403 AGENT_APPROVAL_FORBIDDEN`), recheck live recipient, mailbox, consent, and step targets, and mint a single-use `crm.cadence.send` warrant before dispatch. |
| Composer idempotency, REST reconciliation, and provider-aware outbox | `apps/app/src/lib/composer-idempotency.ts`, `apps/api/src/idempotency-reconcile.ts`, `packages/db/src/idempotency.ts`, `packages/mail/src/index.ts`, `apps/api/src/buyer-effects.ts`, `apps/api/src/routes-ops-health.ts`, `packages/db/src/outbound-intents.ts`, `packages/db/src/mailbox-daily-caps.ts`, `packages/db/src/buyer-outbox.ts`, `packages/db/src/ops-health.ts` | First-party composers (`Record360View`, `InboxWorkspace`) retain a stable client `Idempotency-Key` across retries. Stale REST claims reconcile via `rest_idempotency_key` or `crm_outbound_mail_intents` before reclaim, with non-reclaimable `receipt_uncertain` (`409 IDEMPOTENCY_RECEIPT_UNCERTAIN`). In `crm_buyer_effect_outbox`, `supportsProviderIdempotency` lets Resend auto-retry while AWS SES (and any non-idempotent transport where `supportsProviderIdempotency` is `false`) persists a pre-send `mail_attempt_started` marker, fails closed with `DELIVERY_UNCERTAIN`, and requires admin `POST /v1/ops/delivery-health/buyer-outbox/:effectKey/confirm-sent` on `/governance`. |
| Apollo identity validation and Slack card updates | `packages/db/src/apollo-prospects.ts`, `packages/workers/src/enrichment-providers.ts`, `packages/workers/src/slack-connector.ts`, `apps/api/src/slack-decision.ts`, `apps/api/src/routes-v24.ts` | Single and bulk Apollo enrichment share `validateApolloPersonIdentity` and track in-batch `claimedApolloIds` to reject mismatched or colliding provider IDs. Slack approval callbacks verify `X-Slack-Signature` fail-closed and post decision updates (`approved`, `declined`, `executed`, `failed`) only to validated `https://hooks.slack.com/` `response_url` endpoints. |
| Zod-derived MCP schemas and server | `packages/mcp/src/schema.ts`, `packages/mcp/src/index.ts`, `packages/mcp/src/v24-tools.ts`, `packages/mcp/src/v25-pipeline-tools.ts` | Generates JSON Schemas for all `94` MCP tools directly from runtime Zod validators via `zodToJsonSchema`. Supports MCP `2025-06-18` Streamable HTTP and `mcp-stdio`, exact-name `allowed_tools` allowlists, keyset cursor pagination on `crm_query_records`, and PostgreSQL hourly mutation budgets (`crm_agent_mutation_budgets`). |
| OpenAPI 3.1 contract | `apps/api/src/openapi.ts`, `apps/api/test/rest-idempotency-and-openapi-live-pg.test.mjs`, `apps/api/test/openapi-parameter-parity.test.mjs`, `apps/api/test/mcp-cursor-and-openapi-contract-live-pg.test.mjs`, `apps/api/test/r6-quotes-multisigner-delivery-calendar-live-pg.test.mjs` | Verifies three tiers across `310` paths, `373` total operations (`367` `/v1` operations), and `267` component schemas (`102` forced-RLS tables in summary, `MigrationResult.stage_distribution`, `confirm-sent`). Tier 1 checks route coverage and path-parameter parity for all `367` `/v1` operations plus typed request bodies. Tier 2 spies runtime query and path parameters on `32` probed operations (`31` paths) and `11` Zod schemas plus live PostgreSQL 18 checks on `18` routes and pipeline CRUD/delete. Tier 3 enforces `58` strict multi-key top-level response schemas (out of `351` `/v1` JSON success schemas) validated live on core workflows (`292` secondary `/v1` JSON operations still require only `ok`). |

### Large-module decomposition note

Five legacy or verification files remain large (measured on `main` at `9f2eb49`, PR `#105`) and are being decomposed incrementally by business capability:

- `apps/api/src/app.ts` (`13,674` lines)
- `scripts/verify-founder-journey.mjs` (`9,691` lines)
- `packages/db/src/repository.ts` (`6,774` lines)
- `apps/app/src/app/api/crm/[...path]/route.ts` (`4,205` lines)
- `packages/db/src/phase4.ts` (`4,064` lines)

When modifying one of these domains, extract pure domain logic and transaction helpers into focused capability modules (following `deal-stage.ts`, `suppressions.ts`, `buyer-states.ts`, `composer-idempotency.ts`, `cadence-proposal-decide.ts`, and `idempotency-reconcile.ts`) rather than adding parallel logic inside monolithic handlers.

## Database invariants summary

Full database design details live in [database.md](database.md). The structural guarantees enforced in CI and at runtime are:

- **Forward-only SQL migrations:** `36` contiguous numbered files (`sql/0001_init.sql` through `sql/0036_cadence_governance_and_idempotency_hardening.sql`). Migrations `0001` through `0028` are checksum-pinned in [sql/frozen-migrations.json](../sql/frozen-migrations.json). The verified 36-file manifest SHA-256 digest is `e4facb3a2139e81abf6eee7252432cd0f5a703f6fe02edc14c33c2da253cd166` (reproduce with `LC_ALL=C shasum -a 256 sql/[0-9][0-9][0-9][0-9]_*.sql | shasum -a 256`).
- **Tenant isolation:** All `102` tenant `crm_*` tables (`103` total `public` tables including admin-only `crm_schema_migrations`, with `103` `COMMENT ON TABLE` descriptions) enforce `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` via `(SELECT public.archway_org_id())` for PostgreSQL 18 `InitPlan` hoisting.
- **Least-privilege runtime role:** `crm-api` and `crm-worker` run as `crm_app` (`NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`) and refuse startup under superuser or `BYPASSRLS` roles. `crm_audit_events` and `crm_config_revisions` are append-only (`SELECT, INSERT` plus immutability triggers). `crm_outbound_mail_intents`, `crm_mailbox_daily_sends`, and `crm_email_suppressions` prohibit `DELETE` (`no_delete_tables` in [sql/setup-app-role.sql](../sql/setup-app-role.sql)).
- **Deterministic catalog snapshots:** [sql/schema.sql](../sql/schema.sql) (`pnpm db:schema:check`) and [sql/privileges.json](../sql/privileges.json) (`pnpm db:privileges:check` and `pnpm db:privileges:provision`) fail CI on any schema, comment, trigger, or grant drift.
- **Zero runtime DDL:** Custom objects store JSONB values in `crm_custom_records` plus typed projections in `crm_field_index`, keeping `pg_catalog` constant size (`O(1)`).
- **Single-Postgres coordination:** Idempotency receipts, hourly agent mutation budgets, outbound mail intents, daily send caps, cadence dispatch claims, buyer-effect outbox, import manifests, and local approval warrants all live in PostgreSQL 18.

## Engineering inventory

Every count below is measured directly from the repository on `main` at `9f2eb49` (`v2.7.0` release candidate, PR `#105`).

| Component | Measured count | How to reproduce |
| --- | --- | --- |
| SQL migrations | `36` (`0001` through `0036`) | `ls -1 sql/[0-9][0-9][0-9][0-9]_*.sql \| wc -l` |
| Migration manifest SHA-256 | `e4facb3a2139e81abf6eee7252432cd0f5a703f6fe02edc14c33c2da253cd166` | `LC_ALL=C shasum -a 256 sql/[0-9][0-9][0-9][0-9]_*.sql \| shasum -a 256` |
| `FORCE ROW LEVEL SECURITY` tables | `102` tenant tables (`103` `public` tables) | `rg -c 'FORCE ROW LEVEL SECURITY' sql/schema.sql` |
| OpenAPI 3.1 paths and operations | `310` paths, `373` total ops, `367` `/v1` ops, `267` component schemas (`58` `/v1` ops requiring >1 top-level response key out of `351` JSON success schemas) | `pnpm --filter @archwayai/crm-api... build` then invoke `buildCrmOpenApiSpec('https://api.crm.archwayai.com')` from `apps/api/dist/openapi.js` |
| OpenAPI 3.1 serialized size | `41,168` bytes gzipped (`330,347` raw) hosted; `41,142` bytes gzipped (`330,275` raw) local (`http://127.0.0.1:4201`) | `zlib.gzipSync(Buffer.from(JSON.stringify(buildCrmOpenApiSpec(url)))).length` |
| MCP `2025-06-18` catalog | `94` tools (`41` read-only, `53` read-write), `9` warrant-annotated tools, `6` `crm://*` resources, `4` prompts | `node -e "const { CRM_MCP_TOOLS } = require('./packages/mcp/dist/index.js'); console.log(CRM_MCP_TOOLS.length)"` |
| Bundled CSV fixtures | `18` CRM sample CSVs across `6` sources (`generic`, `hubspot`, `salesforce`, `folk`, `attio`, `apollo`) plus `1` Incoming Leads sample | Inspect `SAMPLE_CSV_BY_OBJECT` and `SAMPLE_CSV_BY_SOURCE` in `apps/app/src/lib/csv-import.ts` |
| Live PostgreSQL 18 acceptance suite | `48` founder journeys on `main` (PR `#105`, including `pg_dump` + `psql` restore and incremental `0001..0030` to `0036` upgrade verification) | `CRM_TEST_DATABASE_URL="$POSTGRES_ADMIN_URL" pnpm run verify:founder` |
| Production-backed Chromium E2E suite | `11` end-to-end flows across `apps/app` and `apps/portals` via portable Apache-2.0 `playwright-core` (mandatory in CI and `.github/workflows/release-images.yml`) | `CRM_TEST_DATABASE_URL="$POSTGRES_ADMIN_URL" CRM_REQUIRE_BROWSER=1 pnpm run verify:ui:prod` |
| Static invariants and AST checks | Workspace invariants (`check`, `check:test`) plus 3 AST checks (`test:db-loop-ratchet`, `test:source-grep-ratchet`, `test:canonical-helpers-ratchet`) | `pnpm run verify:release` (runs all 7 fail-closed gates) |

## Estate scope boundaries

Archway CRM owns B2B sales CRM records, pipelines, quoting, buyer deal rooms, rep inbox and calendar sync, and governed sales agent execution. Four adjacent capabilities stay in separate repositories and must not be duplicated here:

- DAG workflow engines belong in `archway-flows`.
- B2C customer data platforms belong in `archway-connections`.
- Bulk marketing email campaigns belong in `archway-campaigns`.
- Customer support ticket SLA desks belong in `archway-helpdesk`.
