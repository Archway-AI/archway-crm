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
| `packages/contracts` | Holds Zod schemas, canonical ISO-4217 money parsing, strict RFC-4180 CSV parsing, incumbent CRM importers, natural-language filter parsing, signed portal tokens, multi-page Unicode quote PDF rendering, and OIDC JWT verification. |
| `packages/db` | Owns PostgreSQL 18 pooling (`withOrgTx`, `withOrgRead`), migration runner (`applyCrmMigrations`), role assertion (`assertNonPrivilegedRuntimeRole`), and repositories across core records, deals, suppressions, manifests, idempotency, outboxes, and ops health. |
| `packages/config` | Plans and applies `archway.crm.config.v1` starter packs (`packs/*.crm.json`) with `$secretRef` validation. |
| `packages/mail` | Implements Gmail, Microsoft 365, IMAP/SMTP, and Cloudflare BCC mail adapters, Google Calendar and Microsoft Graph calendar adapters, OAuth PKCE and AES-256-GCM token sealing, scope validation, and Resend and AWS SES SigV4 transactional transports. |
| `packages/mcp` | Serves the 94-tool MCP `2025-06-18` JSON-RPC 2.0 server, Zod-to-JSON-Schema generator, `PostgresLocalActionLedger` (`crm_local_warrants`), and Action Ledger v2 client. |
| `packages/workers` | Runs the PostgreSQL-polling background worker loop, OAuth token broker, mailbox sync sweeps, cadence advancement, chunked CSV manifest execution, enrichment waterfalls, Slack connector, Ask engine, embeddings, and relationship scoring. |
| `packages/cli` | Ships the `archway-crm` CLI (`migrate`, `seed`, `import`, `validate`, `plan`, `apply`, `export`, `query`, `ask`, `fs`, `pipelines`, `gtm`, `eval`, `mcp-stdio`). Defaults to `http://127.0.0.1:4201`. |
| `packages/sdk` | Exports `@archwayai/crm-sdk`, the typed TypeScript client with `Idempotency-Key` retries, agent budget helpers, and HMAC-SHA256 webhook verification. |
| `packages/sdk-python` | Exports the zero-dependency Python 3.10+ `archway-crm` SDK covering core, v2.4, v2.5 multi-pipeline, and GTM Command Center routes. |
| `packages/semantic-layer` | Exports the `crm_revenue` metric group, integer-cents Pipeline Waterfall analytics, and DuckDB-compatible rollup SQL. |
| `packages/flow-extension` | Ships the workflow extension manifest and three starter automation templates for `archway-flows`. |
| `apps/api` | Serves the Hono control plane API on port `4201`, OpenAPI 3.1 spec (`/v1/openapi.json`), `/v1/mcp`, standalone auth, REST idempotency, delivery health, and outbox recovery loops. |
| `apps/app` | Serves the Next.js 16 operator workspace on port `3020` (`/sign-in`, `/today`, `/pipeline`, `/inbox`, `/directory/[slug]`, `/records/[slug]/[id]`, `/ask`, `/reports`, `/catalog`, `/governance`). |
| `apps/portals` | Serves the standalone Astro 5 buyer portals on port `4321` (`/q/[token]`, `/apply/[token]`, `/book/[token]`, `/estimate/[token]`). |
| `apps/extension` | Builds and packages the zero-dependency Apache-2.0 Manifest V3 Chromium Browser Clipper saving over `/v1/mcp` (`crm_clip_upsert`). |
| `workers/bcc-router` | Cloudflare Worker that forwards signed BCC mail with decoded MIME content from Cloudflare Email Routing to `/v1/mail/inbound/bcc`. |
| `agent-pack` | Bundles hash-verified `AGENTS.md`, `permissions.json`, `mcp.json`, `config.json`, and `archway.manifest.json`. |

## Business capability ownership map

Use this table to locate the authoritative module for each domain capability. Add new business rules to the owning capability module rather than growing monolithic route or repository files.

| Capability | Authoritative files | Key contracts and invariants |
| --- | --- | --- |
| Canonical deal stages and forecasting | `packages/db/src/deal-stage.ts`, `sql/0035_data_integrity_suppressions_and_import_manifests.sql` | `resolveCanonicalDealStageTx` derives omitted probabilities from active pipeline stages, preserves explicit `probability_bps` overrides, and rejects invalid `(pipeline_slug, stage_slug)` pairs. Trigger `crm_deals_validate_pipeline_stage` enforces valid stages at the database layer. Incumbent imports quarantine ambiguous won or lost labels as `ambiguous_rejected` unless an explicit `stage_map` is supplied. |
| ISO-4217 money and strict RFC-4180 CSV parsing | `packages/contracts/src/money.ts`, `packages/contracts/src/csv.ts`, `packages/contracts/src/importers.ts` | `parseCanonicalMoney` scales decimals with exact `BigInt` arithmetic using ISO-4217 minor-unit exponents (`0` decimals for `JPY`, `KRW`, `VND`, `CLP`, and peers; `3` decimals for `KWD`, `BHD`, `OMR`, `JOD`, `TND`, and peers; `2` decimals for standard currencies) and rejects currency conflicts or invalid ISO codes. `parseStrictCsvMatrix` rejects trailing characters after closing quotes (such as `"Quoted"junk`) and malformed rows. |
| Durable email suppressions and contact identities | `packages/db/src/suppressions.ts`, `packages/db/src/withdraw-consent.ts`, `sql/0035_data_integrity_suppressions_and_import_manifests.sql` | `crm_email_suppressions` (`no_delete_tables`) and `crm_contact_email_identities` preserve opt-outs and hard bounces across primary, secondary, historical, and archived addresses. Enforced across compose-email, mailbox sends, cadences, proposals, GTM capture, person PATCH, Apollo enrichment, Resend webhooks, CDP sync, public forms, and quote simulation. Clearing requires audited `reconsentEmailSuppression`. |
| Resumable chunked import manifests | `packages/db/src/repository.ts`, `packages/workers/src/index.ts`, `sql/0035_data_integrity_suppressions_and_import_manifests.sql` | `crm_import_manifests` tracks `file_sha256`, column mapping, chunk size, and committed chunk indices. `crm_import_manifest_rows` stores an untruncated per-row reconciliation ledger keyed by physical `source_row_number`. Resuming with mismatched content, mapping, or chunk size fails closed with `409 IMPORT_MANIFEST_MISMATCH`. |
| OAuth scopes, privacy tiers, and mail adapters | `packages/mail/src/oauth.ts`, `packages/mail/src/lane1.ts`, `packages/mail/src/calendar.ts`, `packages/workers/src/oauth-broker.ts` | Microsoft 365 requests `Mail.ReadWrite` and `Mail.Send` for Graph Draft-then-Send and MIME replies, selects `internetMessageHeaders` on Graph delta sync, and fails closed with `MAILBOX_INSUFFICIENT_SCOPE` when legacy scopes lack send permission. OAuth onboarding lets operators choose `privacy_tier` (`subject_and_metadata` default, `full_content`, or `metadata_only`), and `/inbox` never fabricates `Re: <Contact Name>` subjects. |
| Cadence governance decisions and warrants | `apps/api/src/cadence-proposal-decide.ts`, `packages/workers/src/index.ts`, `packages/mcp/src/local-ledger.ts`, `apps/app/src/components/CadenceApprovalPanel.tsx`, `sql/0036_cadence_governance_and_idempotency_hardening.sql` | Agent-originated enrollments persist `origin_actor_type = 'agent'` and force `requires_approval = true` server-side. System-only `cadence_send` proposals deduplicate via `crm_agent_proposals_pending_cadence_step_uidx`, reject agent approval attempts (`403 AGENT_APPROVAL_FORBIDDEN`), recheck live person, mailbox, recipient, consent, and step targets, and mint a single-use `crm.cadence.send` warrant before dispatch. |
| Crash-safe REST idempotency reconciliation | `apps/api/src/idempotency-reconcile.ts`, `packages/db/src/idempotency.ts`, `sql/0031_rest_idempotency_receipts.sql`, `sql/0033_agent_mutation_budgets_and_idempotency_uncertain.sql`, `sql/0036_cadence_governance_and_idempotency_hardening.sql` | Persists `Idempotency-Key` receipts with `512 KiB` streaming capture, 20-second lease heartbeats, and non-reclaimable `receipt_uncertain` protection (`409 IDEMPOTENCY_RECEIPT_UNCERTAIN`). Before reclaiming a stale claim on quote issue, compose-email, public booking, or chunked CSV import, `resolveCriticalRouteStaleClaimReconciler` reconciles committed rows via `rest_idempotency_key` or outbound mail intents so crashes never double-execute. |
| Outbound intents, daily send caps, and buyer outbox | `packages/db/src/outbound-intents.ts`, `packages/db/src/mailbox-daily-caps.ts`, `packages/db/src/buyer-outbox.ts`, `apps/api/src/buyer-effects.ts`, `packages/db/src/ops-health.ts` | Tracks durable compose-email intents (`crm_outbound_mail_intents`), atomic UTC daily send caps (`crm_mailbox_daily_sends`), and post-commit quote and booking effects (`crm_buyer_effect_outbox`) with 1-click operator recovery on `/governance`. |
| Apollo identity validation and Slack card updates | `packages/db/src/apollo-prospects.ts`, `packages/workers/src/enrichment-providers.ts`, `packages/workers/src/slack-connector.ts`, `apps/api/src/slack-decision.ts`, `apps/api/src/routes-v24.ts` | Single and bulk Apollo enrichment share `validateApolloPersonIdentity` and track in-batch `claimedApolloIds` to reject mismatched or colliding provider IDs. Slack approval callbacks verify `X-Slack-Signature` fail-closed and post decision updates (`approved`, `declined`, `executed`, `failed`) only to validated `https://hooks.slack.com/` `response_url` endpoints. |
| Zod-derived MCP schemas and server | `packages/mcp/src/schema.ts`, `packages/mcp/src/index.ts`, `packages/mcp/src/v24-tools.ts`, `packages/mcp/src/v25-pipeline-tools.ts` | Generates JSON Schemas for all 94 MCP tools directly from runtime Zod validators via `zodToJsonSchema`. Supports MCP `2025-06-18` Streamable HTTP and `mcp-stdio`, exact-name `allowed_tools` allowlists, keyset cursor pagination on `crm_query_records`, and PostgreSQL hourly mutation budgets (`crm_agent_mutation_budgets`). |
| OpenAPI 3.1 contract | `apps/api/src/openapi.ts`, `apps/api/test/rest-idempotency-and-openapi-live-pg.test.mjs`, `apps/api/test/openapi-parameter-parity.test.mjs`, `apps/api/test/mcp-cursor-and-openapi-contract-live-pg.test.mjs` | Verifies three tiers. Tier 1 checks route coverage and path-parameter name parity across all `366` registered `/v1` operations (`309` paths, `372` total operations, `242` component schemas) against live Hono `app.routes`, plus typed JSON request bodies. Tier 2 runs bidirectional runtime query and path parameter spying across `32` probed operations (`31` paths, including pipeline and stage deletion) and `11` Zod component schemas, plus live PostgreSQL 18 contract checks on pipeline and stage CRUD and delete and `18` routes. Tier 3 validates runtime response schemas across core founder and contract-tested endpoints (not every secondary route). |

### Large-module decomposition note

Four legacy files remain large and are being decomposed incrementally by business capability:

- `apps/api/src/app.ts` (`13,675` lines)
- `scripts/verify-founder-journey.mjs` (`8,021` lines)
- `packages/db/src/repository.ts` (`6,590` lines)
- `packages/db/src/phase4.ts` (`3,582` lines)

When modifying one of these domains, extract pure domain logic and transaction helpers into focused capability modules (following `deal-stage.ts`, `suppressions.ts`, `cadence-proposal-decide.ts`, and `idempotency-reconcile.ts`) rather than adding parallel logic inside monolithic handlers.

## Database invariants summary

Full database design details live in [database.md](database.md). The structural guarantees enforced in CI and at runtime are:

- **Forward-only SQL migrations:** `36` contiguous numbered files (`sql/0001_init.sql` through `sql/0036_cadence_governance_and_idempotency_hardening.sql`). Migrations `0001` through `0028` are checksum-pinned in [sql/frozen-migrations.json](../sql/frozen-migrations.json). The verified 36-file manifest SHA-256 digest is `e4facb3a2139e81abf6eee7252432cd0f5a703f6fe02edc14c33c2da253cd166` (reproduce with `LC_ALL=C shasum -a 256 sql/[0-9][0-9][0-9][0-9]_*.sql | shasum -a 256`).
- **Tenant isolation:** All `102` tenant `crm_*` tables (`103` total `public` tables including admin-only `crm_schema_migrations`, with `103` `COMMENT ON TABLE` descriptions) enforce `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` via `(SELECT public.archway_org_id())` for PostgreSQL 18 `InitPlan` hoisting.
- **Least-privilege runtime role:** `crm-api` and `crm-worker` run as `crm_app` (`NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`) and refuse startup under superuser or `BYPASSRLS` roles. `crm_audit_events` and `crm_config_revisions` are append-only (`SELECT, INSERT` plus immutability triggers). `crm_outbound_mail_intents`, `crm_mailbox_daily_sends`, and `crm_email_suppressions` prohibit `DELETE` (`no_delete_tables` in [sql/setup-app-role.sql](../sql/setup-app-role.sql)).
- **Deterministic catalog snapshots:** [sql/schema.sql](../sql/schema.sql) (`pnpm db:schema:check`) and [sql/privileges.json](../sql/privileges.json) (`pnpm db:privileges:check` and `pnpm db:privileges:provision`) fail CI on any schema, comment, trigger, or grant drift.
- **Zero runtime DDL:** Custom objects store JSONB values in `crm_custom_records` plus typed projections in `crm_field_index`, keeping `pg_catalog` constant size (`O(1)`).
- **Single-Postgres coordination:** Idempotency receipts, hourly agent mutation budgets, outbound mail intents, daily send caps, cadence dispatch claims, buyer-effect outbox, import manifests, and local approval warrants all live in PostgreSQL 18.

## Engineering inventory

Every count below is measured directly from the repository at `v2.7.0`.

| Component | Measured count | How to reproduce |
| --- | --- | --- |
| SQL migrations | `36` (`0001` through `0036`) | `ls -1 sql/[0-9][0-9][0-9][0-9]_*.sql \| wc -l` |
| Migration manifest SHA-256 | `e4facb3a2139e81abf6eee7252432cd0f5a703f6fe02edc14c33c2da253cd166` | `LC_ALL=C shasum -a 256 sql/[0-9][0-9][0-9][0-9]_*.sql \| shasum -a 256` |
| `FORCE ROW LEVEL SECURITY` tables | `102` tenant tables (`103` `public` tables) | `rg -c 'FORCE ROW LEVEL SECURITY' sql/schema.sql` |
| OpenAPI 3.1 paths and operations | `309` paths, `372` total ops, `366` `/v1` ops, `242` component schemas | `pnpm --filter @archwayai/crm-api... build` then invoke `buildCrmOpenApiSpec('https://api.crm.archwayai.com')` from `apps/api/dist/openapi.js` |
| OpenAPI 3.1 serialized size | `39,755` bytes gzipped (`318,279` raw) hosted; `39,729` bytes gzipped (`318,207` raw) local (`http://127.0.0.1:4201`) | `zlib.gzipSync(Buffer.from(JSON.stringify(buildCrmOpenApiSpec(url)))).length` |
| MCP `2025-06-18` catalog | `94` tools (`41` read-only, `53` read-write), `9` warrant-annotated tools, `6` `crm://*` resources, `4` prompts | `node -e "const { CRM_MCP_TOOLS } = require('./packages/mcp/dist/index.js'); console.log(CRM_MCP_TOOLS.length)"` |
| Bundled CSV fixtures | `18` CRM sample CSVs across `6` sources (`generic`, `hubspot`, `salesforce`, `folk`, `attio`, `apollo`) plus `1` Incoming Leads sample | Inspect `SAMPLE_CSV_BY_OBJECT` and `SAMPLE_CSV_BY_SOURCE` in `apps/app/src/lib/csv-import.ts` |
| Live PostgreSQL 18 acceptance suite | `44` founder journeys (including `pg_dump` + `psql` restore and incremental `0001..0030` to `0036` upgrade verification) | `CRM_TEST_DATABASE_URL="$POSTGRES_ADMIN_URL" pnpm run verify:founder` |
| Production-backed Chromium E2E suite | `11` end-to-end flows across `apps/app` and `apps/portals` via portable Apache-2.0 `playwright-core` (mandatory in CI and `.github/workflows/release-images.yml`) | `CRM_TEST_DATABASE_URL="$POSTGRES_ADMIN_URL" CRM_REQUIRE_BROWSER=1 pnpm run verify:ui:prod` |
| Static invariants and AST checks | Workspace invariants (`check`, `check:test`) plus 3 AST checks (`test:db-loop-ratchet`, `test:source-grep-ratchet`, `test:canonical-helpers-ratchet`) | `pnpm run verify:release` (runs all 7 fail-closed gates) |

## Estate scope boundaries

Archway CRM owns B2B sales CRM records, pipelines, quoting, buyer deal rooms, rep inbox and calendar sync, and governed sales agent execution. Four adjacent capabilities stay in separate repositories and must not be duplicated here:

- DAG workflow engines belong in `archway-flows`.
- B2C customer data platforms belong in `archway-connections`.
- Bulk marketing email campaigns belong in `archway-campaigns`.
- Customer support ticket SLA desks belong in `archway-helpdesk`.
