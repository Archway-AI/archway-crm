# Changelog

All notable changes to Archway CRM (`Apache-2.0`) are documented here.

## [2.7.0] - 2027-01-01

### Standalone auth, local PostgreSQL warrants, GTM compatibility, GHCR release images, benchmarks, and unified packaging

- **Standalone email and password login, local PostgreSQL warrants, and `/governance?warrant=` approvals inbox (`sql/0029_standalone_auth_and_warrants.sql`, `apps/api/src/standalone-auth.ts`, `packages/db/src/standalone-auth.ts`, `packages/mcp/src/local-ledger.ts`, `apps/app/src/app/governance/page.tsx`, PR `#66`).** Added first-run admin account creation at `/sign-in` backed by scrypt password hashes (`crm_local_users`) and AES-256-GCM encrypted `HttpOnly` session cookies (`ARCHWAY_CRM_SESSION_SECRET`), with `/api/crm/[...path]` failing closed unless authenticated. Added `PostgresLocalActionLedger` (`crm_local_warrants`, `war_local_v1.*`) and a live `/governance?warrant=<actionId>` approvals inbox so standalone installs enforce single-use, target-bound approval warrants for `closed_won` moves, quote sends, and destructive pipeline edits with zero external Action Ledger dependency.
- **Durable PostgreSQL REST idempotency, OpenAPI 3.1 completion, Attio and Apollo CSV presets, and filtered CSV export (`sql/0031_rest_idempotency_receipts.sql`, `packages/db/src/idempotency.ts`, `apps/api/src/routes-export.ts`, `apps/api/src/openapi.ts`, `apps/app/src/components/CsvImportWizardDialog.tsx`, PRs `#69` and `#72`).** Persisted REST `Idempotency-Key` receipts across restarts in `crm_rest_idempotency_keys` (31 migrations `0001` through `0031`, 94 `FORCE RLS` tables) with `x-idempotent-replayed: true` replay headers and `409 IDEMPOTENCY_KEY_REUSED` payload-mismatch protection. Completed OpenAPI 3.1 typed `$ref` coverage to 228 paths and 284 operations in 14,322 gzipped bytes (`14.0 KiB`). Shipped Attio and Apollo CSV import presets in the operator UI and server-side streaming filtered CSV export (`POST /v1/objects/:slug/export.csv`) with spreadsheet formula-injection neutralization.
- **Data integrity, Gmail sync recovery, two-step Apollo prospecting, quote delivery separation, atomic bookings, and `NULLS LAST` keyset pagination (`sql/0030_booking_exclusion_and_quote_delivery.sql`, `crates/crm-kernel`, `packages/mail/`, `packages/workers/`, `packages/contracts/`, `packages/db/`, PRs `#62`, `#63`, `#64`, `#65`, `#67`, `#68`, `#70`, `#73`).** Hardened Gmail paginated history recovery and degraded-health cadence gating (`deferred_mailbox_unhealthy`), added Cloudflare BCC MIME decoding, empty-workspace bootstrap (`CRM_SEED_DEMO_RECORDS=0`), and Docker Compose SES env parity (`scripts/check-invariants.mjs`), implemented two-step BYO Apollo prospect search and `confirm_credit_spend` enrichment, fixed non-destructive partial re-imports, operational opt-out suppression (`consent_state = 'withdrawn'`), and locale-aware currency parsing, separated quote delivery status (`delivery_status`, `delivery_attempts_json`), made buyer quote acceptance idempotent with PostgreSQL GiST booking exclusions (`409 BOOKING_SLOT_UNAVAILABLE`), emitted canonical `_sort_val` and `NULLS LAST` keyset cursors from `crates/crm-kernel`, moved the optional Temporal UI port to `8234`, and tightened release parity invariants.
- **12-journey PostgreSQL 18 founder acceptance suite, CI gating, standalone smoke hardening, benchmarks, and launch kit (`scripts/verify-founder-journey.mjs`, `scripts/smoke-standalone.mjs`, `scripts/bench-runtime.mjs`, `.github/workflows/ci.yml`, `docs/BENCHMARKS.md`, `docs/LAUNCH-KIT.md`, `docs/OSS-RELEASE-CHECKLIST.md`, `README.md`, PR `#71`).** Verified all 12 day-one founder journeys live over loopback HTTP TCP against PostgreSQL 18.7 (`94` `FORCE RLS` tables, `12/12 PASS`) and wired `pnpm run verify:founder` into CI. Strengthened `scripts/smoke-standalone.mjs` to assert `/v1/pipelines/board`, `/v1/warrants/pending`, `/governance?warrant=act_local_smoke_check` SSR, and `/v1/objects/company/export.csv`. Published 5-trial loopback HTTP and PostgreSQL 18.7 benchmarks alongside the Show HN and Product Hunt launch kit.
- **Default B2B SaaS seed and self-hosted deploy polish (`packs/b2b-core.crm.json`, `packages/cli/src/index.ts`, `deploy/single-host/up.sh`, `deploy/docker-compose.prod.yml`).** Switched `archway-crm seed` default starter pack to `b2b-core` (companies, people, deals, subscriptions custom object, quotes, and signed buyer portal links) and probed PostgreSQL TCP readiness in Docker Compose healthchecks.
- **GTM compatibility, Chrome Clipper packaging, and CSV stage reconciliation (`apps/extension/`, `packages/contracts/src/importers.ts`, `packages/db/src/phase4.ts`, `apps/api/src/routes-gtm-compat.ts`).** Added real MV3 `chrome.scripting.executeScript` DOM extraction for LinkedIn profiles, LinkedIn company pages, Gmail threads, and web pages, plus a zero-dependency 1-command release ZIP packager (`pnpm --filter @archwayai/crm-extension package` outputting `apps/extension/dist/archway-crm-clipper-v2.7.0.zip`). Shipped Cloudflare Turnstile verification on public portals, multi-page Unicode `%PDF-1.4` quote rendering, Apollo prospecting search, Attio CSV import, native Stripe webhook verification, active default pipeline resolution, and CSV deal stage reconciliation against target pipelines.
- **Security, mail deliverability, operator UI, and SDK hardening (`crates/crm-kernel`, `packages/mail/`, `packages/workers/`, `packages/sdk/`, `apps/app/`).** Hardened Rust/WASM kernel UTF-8 and trap handling, MCP RBAC parity, DB concurrency locks, API auth boundaries, AWS SES SigV4 signing, open and click tracking, RFC 8058 unsubscribe headers, webhook replay checks, and worker loop error recovery. Kept REST retries consistent without replaying MCP calls after server errors, kept ongoing and upcoming meetings visible in `/today`, and added read-only Python SDK quickstart docs.
- **Multi-arch GHCR images and migration guide (`.github/workflows/release-images.yml`, `docs/MIGRATING.md`).** Added SHA-pinned GitHub Actions publishing `linux/amd64` and `linux/arm64` images to `ghcr.io/archway-ai/crm-{api,worker,app,portals}`, embedded five Retina workspace and buyer portal screenshots, and published a 5-minute migration guide from HubSpot, Attio, Folk, and Apollo.
- **RBAC parity, `custom_fields` merge, CSV import, forecast filtering, portal validation, SigV4 encoding, and playbook replay fixes (`apps/api/`, `apps/app/`, `apps/portals/`, `packages/contracts/`, `packages/db/`, `packages/mail/`, `packages/workers/`).** Enforced `crm_role_policies` on REST `POST /v1/composite` and `POST /v1/clipper/upsert`, rejected `@ref.<hidden_field>` smuggling with `403 RBAC_FIELD_FORBIDDEN`, masked intermediate composite results, and validated resolved writes in `executeComposite`. Merged partial `custom_fields` patches on `company`, `person`, and `deal`, deleting keys only on explicit `null` or `undefined` while preserving immutable attribution keys, and updated `buildStandardCustomFieldsPatch` so `EditRecordDialog` sends only changed keys without echoing untouched `readonly_fields`. Routed non-standard CSV columns for `company`, `person`, and `deal` into `custom_fields` with duplicate-coalescing merge and attribution preservation in `batchUpsertStandardTx`. Added `slugSchema` validation and `crm_deals` pipeline filtering for `?pipeline=<slug>` in `GET /v1/forecast` (`getQuarterlyForecast`), and wrapped `Astro.request.formData()` in `book/[token].astro` to return HTTP `400` on malformed bodies. Fixed `canonicalizeAwsUri` to single-encode URI path segments for `s3` and double-encode segments for non-S3 AWS services (`ses`, `iam`), and marked payloadless queued playbook replays requiring a trigger payload (`queue_proposal`, `add_memory`, `enroll_cadence`) as `skipped` with explicit step labels and `error_message`.
- **Workspace version alignment.** Aligned root `package.json`, `Cargo.toml`, `Cargo.lock`, all 16 workspace packages and apps, `packages/sdk-python`, `apps/extension/manifest.json`, `agent-pack/archway.manifest.json`, OpenAPI, Agent Card, MCP server metadata, CLI, `/healthz` endpoints, and worker version strings to `2.7.0`.

## [2.6.1] - 2026-12-30

### Kaniko container build compatibility

- **Dockerfile healthcheck compatibility (`deploy/Dockerfile.api`, `deploy/Dockerfile.worker`).** Replaced unsupported `--start-interval` with `--interval=5s` so Kaniko container builds succeed cleanly across CI and self-hosted image pipelines.

## [2.6.0] - 2026-12-30

### PostgreSQL 18 contract gates, SHA-256 migration ledger, N+1 batching, behavioral test checks, and OSS release hygiene

- **PostgreSQL 18 migration ledger, privilege manifest, and `public.archway_org_id()` RLS helper (`sql/0024` through `sql/0028`, `packages/db/src/pool.ts`, `scripts/db-privileges.mjs`, `scripts/db-schema.mjs`, `docs/database.md`).** Added advisory-locked SHA-256 migration tracking (`crm_schema_migrations`), pinned frozen migration checksums in `sql/frozen-migrations.json`, hoisted tenant isolation policies onto `(SELECT public.archway_org_id())` for PostgreSQL 18 `InitPlan` evaluation, enforced 100% table comments and zero `sql/schema.sql` drift, and added a live privilege manifest gate (`sql/privileges.json`) plus `runtime-smoke.mjs`.
- **N+1 loop batching and canonical helpers (`packages/db/`, `packages/contracts/`, `scripts/check-db-loop-queries.mjs`, `scripts/check-canonical-helpers.mjs`, `scripts/check-source-grep-tests.mjs`).** Batched 8 N+1 database loops into bulk `UNNEST` and CTE queries, unified canonical domain, email, and hash helpers, migrated source-grep tests to behavioral suites, and added AST regression checks in CI.
- **Outreach safety, snapshot concurrency, and meeting brief fixes (`packages/db/`, `packages/workers/`, `apps/api/`).** Preserved contact opt-outs across cohort imports and edits, kept outreach paused across overlapping critical Helpdesk tickets (`sql/0028`), serialized daily pipeline snapshot superseding (`sql/0027`), bound meeting briefs to the target record with retained evidence, and fixed negative mail fixture assertions.
- **Open-source day-one hygiene (`scripts/check-invariants.mjs`, `apps/api/src/openapi.ts`, `README.md`, `docs/OSS-RELEASE-CHECKLIST.md`).** Added tracked-file local workstation path checks (`[no-local-paths]`), aligned the local OpenAPI dev server URL to `http://127.0.0.1:4201`, added the 2-minute quickstart and architecture diagram to `README.md`, and synchronized table, path, and MCP tool counts across documentation.

## [2.5.0-rc.1] - 2026-12-25 (OSS Prod Preview)

### GTM Command Center, Execution-Time Commercial Eligibility Interlock, Capture Idempotency, UI/UX Tightening, and SDK Parity

- **Execution-Time Commercial Eligibility & Outbound Interlock (`packages/db/src/phase2.ts`, `packages/workers/src/index.ts`, `apps/api/src/cadence-rotation.ts`, `apps/api/src/app.ts`).** Added 1-RTT `FORCE RLS` eligibility lookup (`getCommercialEligibilityFlags`) checking `lifecycle_stage = 'customer'`, active ARR, closed-won deals, and unresolved 30-day `HIGH`/`URGENT` Helpdesk tickets. Enforced fail-closed suppression at both `POST /v1/cadences/enroll-batch` (`EXISTING_CUSTOMER_SUPPRESSED`, `OPEN_CRITICAL_SUPPORT_ESCALATION`, `OUTBOUND_INTERLOCK_ACTIVE`) and step execution time inside `advanceRepCadenceStep` (`paused_existing_customer`, `paused_support_escalation`, `paused_outbound_interlock`). Added `CRM_DISABLE_AUTOMATED_OUTBOUND=1` fail-closed kill switch without any new SQL migrations, OpenAPI paths, or MCP tools.
- **Deterministic GTM Capture Idempotency & Consumer-Domain Hygiene (`apps/api/src/gtm-router.ts`, `apps/api/src/app.ts`, `packages/contracts/src/v24.ts`).** Hardened `POST /v1/gtm/capture` to deduplicate redeliveries via `Idempotency-Key` or `submission_id` (returning `200 { ok: true, deduplicated: true, notification_status: "skipped" }` with zero duplicate companies, activities, or `/today` proposals), block consumer email domains (`gmail.com`, `hey.com`, `pm.me`, `fastmail.com`, and peers) from polluting company `domain_norm`, and report non-blocking `notification_status` (`dispatched`, `skipped`, `failed`).
- **2027 Agentic GTM Loop (Waves M–U).** Shipped Middle-Out GTM Capture Router (`POST /v1/gtm/capture`), immutable origin-bucket locking, 4-field closed-deal return stroke (`POST /v1/deals/:id/outcome`), Origin Bucket ROI analytics, Closed-Lost Revival Radar & proposal queueing, Zero-PII Quarterly Evidence Drops, Living Account GTM Journey Briefs & manual lane promotion, Buying Committee Multi-Threading Gaps, GTM Knowledge Dreaming Loop (`POST /v1/gtm/dream`), Live 3-Step Buyer Journey Simulator (`POST /v1/gtm/simulate-journey`), Morning GTM Command Sweep (`POST /v1/gtm/command-sweep`), Unified Revenue Command Center Digests, Multi-Inbox Sequence Rotation (`POST /v1/cadences/enroll-batch`), GTM GitOps (`export`/`diff`/`apply`), and public Astro Pricing Estimator portal (`/estimate/[token]`).
- **Inbox Sequences & Product Polish (`InboxWorkspace.tsx`, `SequenceTemplatesPanel.tsx`).** Removed the duplicate legacy empty sequence table below `Enroll Contact in Sequence`, synchronized single-contact enrollment directly into the unified `Active Sequence Runs & Multi-Inbox Rotation` console, surfaced a `Customer & Support Guard` status indicator, and rendered human-readable status pills for customer/support/interlock-paused runs.
- **Python SDK & OSS Release Readiness (`packages/sdk-python/archway_crm/gtm.py`, `agent-pack/AGENTS.md`, `README.md`, `docs/OSS-RELEASE-CHECKLIST.md`, `.env.example`).** Added `GtmMixin` (17 methods + 17-method unit test suite) to `ArchwayCrmClient` with zero external dependencies, added `Facts vs. Decisions` and commercial eligibility guardrails to `agent-pack/AGENTS.md`, synchronized `README.md` to 216 OpenAPI paths / 94 MCP tools / 91 `FORCE RLS` tables, and updated `docs/OSS-RELEASE-CHECKLIST.md`.

### Security: agent principals are default-deny (breaking)

- `allowed_tools` is a list of up to 128 exact tool names. Omitted means none. Entries with `*`, `?`, spaces, or no characters are rejected, and a stored value that fails the same rule grants nothing. MCP matches names exactly.
- Agent keys can no longer write through REST, whatever their tools, except proposals, simulations, lease claim and release, and handoff runs. `archway-crm ask` and `archway-crm fs put|rm` now use `--token` or `ARCHWAY_CRM_TOKEN`, never `ARCHWAY_CRM_AGENT_KEY`, and stop before sending anything when neither holds a person's token. This also affects the write methods of the TypeScript and Python SDKs built with an agent key, older versions of the Chrome clippers that wrote over REST (current versions save through `/v1/mcp`), the v2.4.0 REST writes (including Ask, backfill, batch enrichment, semantic reindex and Slack), the v2.5.0 pipeline and stage writes, cross-pipeline deal transfer and Ask pipeline apply (including `archway-crm pipelines create|transfer` given an agent key as `--token`; over MCP use `crm_manage_pipeline`, `crm_manage_pipeline_stages` and `crm_transfer_deal_pipeline`) and the read-only `POST /v1/search/semantic`, and any script that writes over REST with one. Use `/v1/mcp`, or a person's token.
- The REST exemption for query routes now covers only `POST /v1/analytics/query` and `POST /v1/objects/{slug}/query`, not every path ending in `/query`.
- `crm://agents/status` is closed to every agent principal.
- The `default_deny_agent_principals` migration rewrites each stored `*` or prefix wildcard to the tools it matched, drops names of no tool from the rows it rewrites, empties malformed values, and records the previous value in the audit log. Rewritten agents do not receive tools added later.
- Deploy order: run the migration first, then roll out the new API. In between, the old API answers 500 when asked to create a principal without an explicit tool list. New code against unmigrated rows denies those agents every tool. Running processes can keep a cached tool list for up to 15 seconds after the migration.
- Before this migration, a `*` agent could write over REST through the old API. After it, even the old API refuses, and going back to the old image does not restore those writes. Use the rollback below.

#### Roll back the default-deny migration

1. Put the old image back first. The new API gives no tools to an agent whose list holds a wildcard.
2. Save the block below as `rollback-default-deny.sql`. Run it as the owner of the tables or as a superuser: `psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f rollback-default-deny.sql`. It is one statement, so an error changes nothing.
3. Wait 15 seconds for cached tool lists to expire.

Each rewritten agent gets its previous list back. This grants wildcard access again, including where the old API read a malformed value as every tool. An agent whose list changed after the migration keeps the new list, and the run prints its org and slug. Agents created after the migration keep their lists. The next deploy of the new code runs the migration again.

```sql
DO $rollback$
DECLARE
  changed record;
BEGIN
  -- FORCE RLS binds the table owner too. Lift it for this transaction only.
  ALTER TABLE public.crm_agent_principals NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.crm_audit_events NO FORCE ROW LEVEL SECURITY;

  ALTER TABLE public.crm_agent_principals DROP CONSTRAINT IF EXISTS crm_agent_principals_allowed_tools_check;
  ALTER TABLE public.crm_agent_principals ALTER COLUMN allowed_tools_json SET DEFAULT '["*"]'::jsonb;

  -- With nothing on record there is no list to restore, so stop instead of reporting success.
  IF NOT EXISTS (
    SELECT 1 FROM public.crm_audit_events
    WHERE object_slug = 'agent_principal' AND source_kind = 'cli' AND actor_kind = 'sync'
      AND actor_id = 'migration:default_deny_agent_principals'
  ) THEN
    RAISE EXCEPTION 'no audit rows from the default-deny migration in this database; nothing was changed';
  END IF;

  -- The newest rewrite of each agent that no rollback has undone yet.
  CREATE TEMPORARY TABLE rollback_default_deny ON COMMIT DROP AS
  SELECT record_id, org_id, previous, rewritten
  FROM (
    SELECT DISTINCT ON (record_id) record_id, org_id, actor_id,
           field_changes_json->'allowed_tools'->'from' AS previous,
           field_changes_json->'allowed_tools'->'to' AS rewritten
    FROM public.crm_audit_events
    WHERE object_slug = 'agent_principal' AND source_kind = 'cli' AND actor_kind = 'sync'
      AND actor_id IN ('migration:default_deny_agent_principals', 'rollback:default_deny_agent_principals')
    ORDER BY record_id, occurred_at DESC, id DESC
  ) AS latest
  WHERE actor_id = 'migration:default_deny_agent_principals';

  FOR changed IN
    SELECT p.org_id, p.slug
    FROM public.crm_agent_principals AS p
    JOIN rollback_default_deny AS r ON r.record_id = p.id AND r.org_id = p.org_id
    WHERE p.allowed_tools_json <> r.rewritten
  LOOP
    RAISE NOTICE 'kept the current list of agent % in org %, changed after the migration', changed.slug, changed.org_id;
  END LOOP;

  WITH restored AS (
    UPDATE public.crm_agent_principals AS p
    SET allowed_tools_json = r.previous, updated_at = now()
    FROM rollback_default_deny AS r
    WHERE p.id = r.record_id AND p.org_id = r.org_id AND p.allowed_tools_json = r.rewritten
    RETURNING p.id, p.org_id, r.previous, r.rewritten
  )
  INSERT INTO public.crm_audit_events
    (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
  SELECT org_id, 'agent_principal', id, 'update', 'cli', 'sync', 'rollback:default_deny_agent_principals',
         jsonb_build_object('allowed_tools', jsonb_build_object('from', rewritten, 'to', previous))
  FROM restored;

  ALTER TABLE public.crm_agent_principals FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.crm_audit_events FORCE ROW LEVEL SECURITY;
END $rollback$;
```

The block stops with `no audit rows from the default-deny migration` when this database holds no record of a rewrite. That is expected when no agent held a wildcard or a malformed list. Check that you are on the right database. The constraint is then still in place, and the old API cannot create an agent without an explicit tool list. To remove it and restore the old default, run:

```sql
ALTER TABLE public.crm_agent_principals DROP CONSTRAINT IF EXISTS crm_agent_principals_allowed_tools_check;
ALTER TABLE public.crm_agent_principals ALTER COLUMN allowed_tools_json SET DEFAULT '["*"]'::jsonb;
```

### Browser clippers save with an agent key that names its tools

- **Update the server before you use the new extensions.** Both Chrome clippers now save through `POST /v1/mcp` with `crm_clip_upsert`. An older server drops the industry, LinkedIn URLs, page address, source type and note of a clip, and replaces stored names with the clipped ones.
- REST and MCP store a clip through one server function. A match keeps its stored names, and a missing first or last name is filled only when the other one matches. A company without a domain now keeps its LinkedIn URL.
- Neither clipper fills in a company domain from the page address of a web page. Each offers the page's host as a choice, and says when no domain was stored. A repeat save without a domain creates another company.
- On a plain web page the extension popup fills no company field. A company is saved only when one is typed or the offered host is taken. The sidebar save sends a company only, named from the page title, or from the host when the host is taken.
- The sidebar labels a record found by the page's host as a possible match, and does not search by itself on a site that many companies share. The popup names a typed domain or email it cannot use, and saves nothing.
- The extensions no longer ask for enrichment. Start it in the CRM.

## [2.5.0] - 2026-12-24

### Multi-Pipeline Customization, Visual Stage-Gate Builder, Cross-Pipeline Deal Transfers, and Governed Agent Pipeline Authoring

- **Additive Pipeline Schema & Concurrency Constraints (`sql/0021_v25_pipeline_customization.sql`, `packages/contracts/src/v25-pipelines.ts`, `packages/db/src/v25-pipelines.ts`).** Added `description`, `display_order`, `currency` (`^[A-Z]{3}$` check), `archived_at`, and single-active-default unique index on `crm_pipelines`. Built `CrmPipelineAdminRepository` with 1-RTT live per-stage deal counts, `SELECT ... FOR UPDATE` serialization, zero-orphan deal migration on stage/pipeline removal (preserving closed deal statuses), 4 built-in starter templates (`New Business`, `Renewals & Expansion`, `Partner Channel`, `Wholesale & Enterprise`), and live pipeline syncing into `GET /v1/config/export`.
- **Pipeline CRUD, Deal Transfer & Two-Tier Agent Governance (`apps/api/src/routes-v25-pipelines.ts`, `apps/api/src/app.ts`, `packages/db/src/repository.ts`).** Added 12 REST endpoints (`/v1/pipelines`, `/v1/pipelines/:slug`, `set-default`, `/stages`, `/stages/:stageSlug`, `/v1/deals/:id/transfer-pipeline`, and `/v1/agent/ask/apply-pipeline`) bringing OpenAPI 3.1 to 176 paths (228 operations). Enforced `crm_workspace_policies` (`data_model` and `deletion`) across `in_app`, `agents`, and `api` channels, `detectStageGateWeakening` (including `won` stage-category downgrades and fail-closed malformed gate handling), transactional TOCTOU guards, cross-pipeline Stage-Gate enforcement on `PATCH /v1/objects/deal/records/:id`, human and agent `requires_approval` parity, and Action Ledger `war_v1` warrant binding for destructive edits and gate weakening.
- **Visual Pipeline & Stage-Gate Builder UI (`PipelineBuilderDrawer.tsx`, `DealTransferPipelineDialog.tsx`, `PipelineBoard.tsx`, `CatalogSettingsView.tsx`, `Record360View.tsx`, `AskWorkspace.tsx`).** Added `+ New Pipeline` and `Customize Pipeline` slide-over builder in `/pipeline`, embedded `Pipelines` studio tab in `/catalog`, `Transfer Pipeline` modal on Deal Record 360, and natural-language `/ask` pipeline proposals with 1-click Apply.
- **94-Tool MCP, TypeScript/Python SDKs, CLI & Wave 23 Live Postgres 18 E2E (`packages/mcp/src/v25-pipeline-tools.ts`, `packages/sdk/src/v25.ts`, `packages/sdk-python/archway_crm/v25.py`, `packages/cli/src/index.ts`, `apps/api/test/wave23-v25-pipelines-live-pg.test.mjs`).** Added `crm_list_pipelines`, `crm_manage_pipeline`, `crm_manage_pipeline_stages`, and `crm_transfer_deal_pipeline` (94 MCP tools total, 9 Action Ledger warrant-gated), updated `agent-pack/permissions.json` + manifest hashes, added `archway-crm pipelines <list|get|create|transfer>` CLI commands, added 13 Python SDK unit tests (49 total), and added Wave 23 live Postgres 18 `FORCE RLS` end-to-end and security regression tests.

## [2.4.0] - 2026-12-24

### Agent-First Platform Parity Release: Full-Screen Streaming Ask & Act (`/ask`), Semantic Embeddings, Native Slack Connector, Enrichment Waterfall Providers, Relationship Intelligence Graph, Spreadsheet Directory & Custom Record Layouts, Interactive SVG Analytics, Email Engagement Tracking & Sequence A/B Testing, Chromium Browser Clipper, and Enterprise Administration

- **Full-Screen Streaming Ask & Act (`/ask`) and Governed AI Backfill (`apps/app/src/app/ask/page.tsx`, `AskWorkspace.tsx`, `AskRichArtifacts.tsx`, `packages/workers/src/ask-v24-engine.ts`, `field-backfill.ts`).** Added multi-turn persisted Ask threads with SSE token streaming, dynamic CRM tool calls, inline sortable tables, inline SVG charts, chat-proposed schema evolution (`apply-schema`), and Action Ledger-gated batch AI field backfill (`POST /v1/backfill/jobs`, `apply`, `cancel`) with full human RBAC row-scope and field-write enforcement.
- **Dense Semantic Embeddings (`sql/0019_v24_agent_platform_parity.sql`, `packages/workers/src/embeddings.ts`).** Added `crm_semantic_embeddings` with pure Postgres 18 `real[]` vectors and `crm_cosine_similarity(real[], real[])` (zero extension dependency for `postgres:18-alpine`), OpenAI/OpenRouter/Gemini `/v1/embeddings` support with deterministic 256-dim fallback, RBAC-filtered semantic search (`POST /v1/search/semantic`), and admin-gated reindex (`POST /v1/search/embeddings/reindex`).
- **Native Slack Connector (`packages/workers/src/slack-connector.ts`, `SlackConnectorPanel.tsx`).** Added Block Kit Meeting Prep briefs, Deal Alerts, and interactive Action Ledger Approve/Reject cards with HMAC-SHA256 `X-Slack-Signature` verification using per-org derived signing secrets, `CRM_SLACK_` env-ref restriction, `hooks.slack.com` host pinning, `team_id` binding, callback replay deduplication, and pending-only proposal guards.
- **Always-On Commercial Enrichment Waterfall (`packages/workers/src/enrichment-providers.ts`, `EnrichmentProvidersPanel.tsx`).** Added ordered provider waterfalls for Apollo, People Data Labs, Clearbit/Breeze, and Custom Webhooks with SSRF protection, `CRM_ENRICH_` env-ref allowlisting, auto-enrich on record creation, and batch enrichment.
- **Relationship Intelligence & Warm-Intro Team Graph (`packages/workers/src/relationship-intelligence.ts`, `RelationshipHealthCard.tsx`).** Added `0..100` recency-decayed relationship scoring (`very_strong`, `strong`, `warm`, `weak`, `cold`), median reply hours, 30-day trend, and strongest internal colleague warm-intro paths while excluding `private` activities and enforcing RBAC row scope.
- **Spreadsheet-Grade Directory UX & Custom Record 360 Layouts (`DirectoryView.tsx`, `RecordLayoutEditorDrawer.tsx`, `Record360View.tsx`).** Added column drag-resize handles, sticky pinned primary column, Arrow/Enter keyboard grid navigation, persisted saved-view column layouts, and per-object Record 360 section visibility and ordering (`crm_record_layouts`).
- **Interactive SVG Analytics Charts & Multi-Tab Dashboards (`InteractiveSvgCharts.tsx`, `CustomWidgetsSection.tsx`, `packages/db/src/v17-engine.ts`).** Added interactive `line`, `area`, `stacked_bar`, `bar`, `funnel`, and `pivot` SVG charts, `day|week|month|quarter` time-bucketed queries, RBAC-scoped cross-object Company joins, `win_rate` metric, multi-tab custom dashboards (`crm_report_dashboards`), and scheduled Slack digest delivery.
- **Email Engagement Tracking, Per-Mailbox Send Limits & Sequence A/B Testing (`packages/workers/src/email-tracking.ts`, `SequenceTemplatesPanel.tsx`).** Added opt-in HMAC-signed 1x1 transparent GIF open pixels (`GET /v1/track/open/:token.gif`), SSRF-safe signed 302 click redirects (`GET /v1/track/click/:token`), per-mailbox hourly and daily send budgets, and Sequence Variant A/B enrollment stats.
- **Apache-2.0 Chromium Browser Clipper Extension (`apps/extension/`).** Added a zero-dependency Manifest V3 Chromium popup and sidepanel extension for Gmail and LinkedIn profile clipping directly into Archway CRM with 11 unit tests.
- **Enterprise Standalone Admin, 90-Tool MCP & SDK Parity (`packages/workers/src/enterprise-admin.ts`, `EnterpriseAdminPanel.tsx`, `packages/mcp/src/v24-tools.ts`, `packages/sdk/src/v24.ts`, `packages/sdk-python/archway_crm/v24.py`).** Added hierarchical sales teams, round-robin territory auto-assignment rules, SAML/OIDC SSO configuration, RFC 7643/7644 SCIM 2.0 Users & Groups provisioning with scoped human-only bearer tokens (`crm_scim_*`), a 6-app Connector Catalog (Stripe, Linear, Slack, Segment, Intercom, Snowflake), 14 new `FORCE RLS` tables (89 total), 169 OpenAPI paths (216 operations), 16 new MCP tools (90 total, 6 Action Ledger warrant-gated), full TypeScript and Python SDK coverage, and the Wave 22 live Postgres 18 E2E suite.

## [2.3.7] - 2026-12-24

- Added 1-RTT writable CTE fast paths (`withOrgWriteQuery`) in `packages/db/src/repository.ts` for `createRecord` (company, person, deal with atomic `crm_audit_events` write), `updateRecord` (reusing caller-verified `preloadedExisting` to avoid duplicate `SELECT` and folding `UPDATE` plus `crm_audit_events`), `createActivity` (including atomic `crm_people.last_contacted_at` update), and `createTask` (standalone and built-in linked targets), cutting record creation from 5 database round-trips to 1 and updates from 5 to 6 round-trips to 2.
- Added headroom-guarded 10-second per-org record count caching with immediate invalidation on `updateOrgQuotas` in `packages/db/src/phase4.ts`, eliminating four full-table `COUNT(*)` scans on every `POST /v1/objects/:slug/records` while enforcing exact live counts within 10 records of `max_records`.
- Lazy-loaded `CommandBar`, `CreateRecordDialog`, and `RevenueAgentDrawer` in `CrmAppFrame` (extracting zero-UI event dispatch into `apps/app/src/lib/revenue-agent-events.ts`), lazy-loaded inactive studio tabs in `CatalogSettingsView`, and added tenant- and actor-scoped in-process SSR caching (5s `/v1/shell`, 15s `/v1/metadata`) in `apps/app/src/lib/crm-api.ts` with immediate mutation invalidation in the `/api/crm` proxy.

## [2.3.6] - 2026-12-24

- Collapsed `workspace.listInboxThreads` (including record titles, owners, `triage_state`, and `internal_notes`) from 3 to 4 sequential database round-trips into one 1-RTT CTE JSONB query, and added 1-RTT `workspace.getInboxSupportBootstrap` so `/v1/inbox/bootstrap` drops from 11+ pool checkouts to 4 in one parallel wave.
- Collapsed all three agent dry-run simulations in `packages/db/src/simulator.ts` (`stage_move`, `quote_issue`, `merge`), bulk capture candidate lookup in `packages/db/src/v22-intelligence-collab.ts`, and `listCadenceRuns` in `packages/workers/src/index.ts` to 1-RTT `withOrgReadQuery`, eliminating every remaining multi-RTT operational `withOrgRead` call across `@archwayai/crm-db`.
- Added `Server-Timing: app;dur=<ms>` instrumentation on `apps/api`, raised Node HTTP `keepAliveTimeout` to 65 seconds (`headersTimeout` 66 seconds) on `apps/api/src/server.ts` so Cloudflare and Vercel reverse proxies reuse warm sockets, and added Cloudflare edge caching (`Cache-Control: public, max-age=300, s-maxage=300, stale-while-revalidate=600`) for public portal landing and demo routes (`/`, `/llms.txt`, `/{q,apply,book}/demo`) while enforcing `private, no-store` on all live signed customer links.

## [2.3.5] - 2026-12-23

- Wired server-side bootstrap hydration into `/inbox`, `/catalog`, `/reports`, and `/governance` via `fetchInboxBootstrap`, `fetchCatalogBootstrap`, `fetchReportsBootstrap`, and `fetchGovernanceBootstrap`, eliminating the remaining client mount fetch waterfall so all eight workspace routes issue zero client API calls on mount.
- Collapsed public Buyer Quote Room loading (`GET /v1/public/quotes/:token`) into a single 1-RTT writable CTE (`withOrgWriteQuery`) spanning portal access increment, quote, line items, deal, company, shared documents, milestones, comments, and signers, cutting database hops from 3 sequential round-trips and 6 connections to 1 round-trip and 1 connection.
- Collapsed `getEstateSignalsForRecord` (4 round-trips to 1 round-trip fast path for active built-in records with merge-redirect fallback), `getBookingAvailability` (3 to 1), `resolveContactAndOpenDealByEmail` (3 to 1), `getCapturePolicy` (2 to 1), `deliverWebhook` read (2 to 1), and cached `runCustomAnalyticsQuery` (4 to 1 via `withOrgReadQuery` `SET LOCAL statement_timeout`).
- Collapsed `/v1/catalog/bootstrap` (4 queries to 1) and `/v1/governance/bootstrap` core reads (11 queries to 1 via `getGovernanceCoreBootstrap`) into single-connection JSONB queries, and enabled `hono/compress` gzip HTTP compression on `apps/api` for JSON and text routes while bypassing SSE streams and binary downloads.

## [2.3.4] - 2026-12-23

- Folded actor-scoped notifications (`notifications` and `unreadNotificationsCount`) into 1-RTT `GET /v1/shell` with 5s per-actor caching, eliminating the mount `/api/crm/notifications` fetch across all seven workspace routes (`NotificationBell` keeps 60s polling and SSE live updates).
- Parallelized SSR `fetchEstateSignals` alongside `fetchRecordContext` in `/records/[slug]/[id]`, bringing `/today`, `/pipeline`, `/directory/*`, and `/records/[slug]/[id]` to zero client API fetches on mount and `/inbox`, `/catalog`, `/reports`, and `/governance` to one client bootstrap fetch on mount.
- Converted all read-only queries in `packages/db/src/phase2.ts` (`listMailboxes`, `getMailbox`, `getMailboxAndRecipientForSend`, `getPublicQuoteRoom`, `getRevenueAnalytics`) and `listQuoteSigners` from `withOrgTx`/`withOrgRead` multi-query loops into 1-RTT pipelined `withOrgReadQuery` JSONB queries, cutting public Buyer Quote Room and revenue analytics DB round-trips by 4x to 5x.

## [2.3.3] - 2026-12-23

- Folded `pendingCaptures`, `pendingCaptureCount`, and `meetingPreps` into the single 1-RTT `/v1/today` JSONB query (with RBAC enforcement) so `/today` hydrates `AutoCaptureQueueCard` and `MeetingPrepPanel` directly from SSR with zero mount fetch waterfall.
- Folded `memories`, `documents`, and `meetingPreps` into the single 1-RTT `getRecordContext` JSONB query so `/records/[slug]/[id]` eliminates 3 client mount requests.
- Extended `GET /v1/reports/bootstrap` to pre-evaluate custom `widgets` and return `widget_results` plus `objects` in parallel, eliminating N+2 client fetches on `/reports`, and passed SSR `pipelines` into `DirectoryView` to drop the redundant client `/api/crm/metadata` call on `/directory/deal`.
- Parallelized independent org sweeps inside `runWorkerTickForOrg`, moved remaining worker reads (`dueCadences`, `listPlaybookRuns`) to 1-RTT `withOrgReadQuery`, and upgraded GitHub Actions to Node 24-native majors (`actions/checkout@v6`, `actions/setup-node@v6`, `pnpm/action-setup@v5`).

## [2.3.2] - 2026-12-23

- Converted remaining database reads across `revenue`, `v20-collab-sequences`, `v18-estate-evals`, `v18-deal-room`, `coordination`, `oauth-vault`, `phase4`, `workspace`, `search`, and `repository` to 1-RTT pipelined `withOrgReadQuery`, collapsed multi-query `getQuarterlyForecast`, `getMultiTouchAttribution`, `listNotifications`, and `listSequenceTemplates` into single-query JSONB reads, parallelized `getEstateSignals` (11 RTTs down to 4), added a 1-RTT cached-schema fast path to `getRecord`, and added a 5s org cache on `getShellSummary`.
- Added 30s per-token/org caching to `fetchConsoleFrame` in `apps/app`, expanded `GET /v1/governance/bootstrap` to hydrate all 14 governance sections in 1 HTTP request, and added `GET /v1/inbox/bootstrap`, `GET /v1/catalog/bootstrap`, and `GET /v1/reports/bootstrap` (133 OpenAPI paths) wired into `GovernanceView`, `InboxWorkspace`, `CatalogSettingsView`, and `ReportsDashboardView`.

## [2.3.1] - 2026-12-23

- Added `sql/0018_v231_perf_indexes_and_rls_initplan.sql` upgrading all 75 Postgres 18 `FORCE RLS` policies to scalar-subquery InitPlan evaluation and adding 15 operational and hybrid-search B-tree/GIN indexes (`crm_tasks`, `crm_deals`, `crm_quotes`, `crm_role_policies`, `crm_activities`, `crm_bulk_jobs`, FTS, and `pg_trgm`).
- Converted single-statement DB reads across `v17`, `v21`, `v22`, `v23`, `enterprise`, and `search` repositories to 1-RTT pipelined `withOrgReadQuery`, parallelized `listInboxThreads` record lookups, and added pool-scoped TTL caches with immediate write invalidation for RBAC policies, playbook rules, workspace policies, validation rules, formula fields, and agent token auth (with non-blocking 60s-throttled `last_seen_at` writes).
- Fixed `hybridSearch` to filter through all GIN FTS and `pg_trgm` indexes with semantic term expansion and zero-hit fallback, and added 500-row `UNNEST` batching for custom-object bulk imports.
- Cached imported JWKS `KeyObject` instances in `@archwayai/crm-contracts`, cached serialized discovery documents (`/v1/openapi.json`, `/v1/agent-card.json`, `/v1/llms.txt`, `/v1/llms-full.txt`) with `ETag` + `public, max-age=300, s-maxage=300`, parallelized `PATCH`, `/context`, `/v1/agent/ask`, and Next.js `RootLayout` fetches, folded `onboardingCounts` into `/v1/today`, and added `GET /v1/governance/bootstrap` (130 OpenAPI paths).

## [2.3.0] - 2026-12-23

### Agent-First Platform Release: Dual-Mode `archway-kb` & Skills Virtual Filesystem, Per-User Cross-Chat Memory, Three-Channel Governance Policies, Soft Delete Restore, Capture Policies & Exclusion Quarantine, Outbound MCP Connectors, Cross-Record Validation & Formula Engine, Durable Held Playbooks, Autonomous Meeting Prep, Python SDK, and `/v1/llms-full.txt`

- **Dual-Mode Knowledge & Skills Virtual Filesystem (`archway.kb.v1` + Standalone).** Added `GET/PUT/PATCH/DELETE /v1/filesystem/*`, `POST /v1/kb/propose`, `ArchwayKbBridge`, four built-in read-only system skills (`meddicc-qualification`, `discovery-followup`, `stale-deal-rescue`, `executive-qbr-brief`), and `KnowledgeSkillsPanel.tsx` in `/catalog` so Archway CRM pairs cleanly with `Archway-AI/archway-kb` across the Estate while running self-contained standalone.
- **Private Per-User Cross-Chat Agent Memory (`crm_user_agent_memories`).** Added `GET/POST/DELETE /v1/agent/memory` isolated per `(org_id, actor_id)` with automatic preference extraction during `/v1/agent/ask`.
- **Three-Channel Governance Policy Matrix, Personal Agent Settings, and Soft Delete Restore (`crm_workspace_policies`, `GovernancePoliciesPanel.tsx`).** Added `GET/PUT /v1/governance/policies` enforcing `owners_only`, `owners_and_admins`, and `no_one` separately across `in_app`, `agents`, and `api` channels, `GET/PUT /v1/agent/settings` with mandatory delete confirmation, and `GET /v1/deleted-items` + `POST /v1/objects/:slug/records/:id/restore`.
- **Mailbox Capture Modes, Reversible Exclusion Quarantine & Outbound MCP Client Connectors (`crm_capture_policies`, `crm_excluded_activities`, `crm_mcp_connectors`, `CaptureRulesStudioPanel.tsx`).** Added four-mode mail capture policies (`off`, `on_reply`, `on_outbound`, `always`), five built-in plus custom plain-English exclusion categories with one-click restore from quarantine, and SSRF-hardened outbound MCP client connectors refusing `env:` secret refs and enforcing Action Ledger warrants on connector writes.
- **Cross-Record Validation Rules, Safe Formula/Rollup Engine, Durable Held Playbooks & Autonomous Meeting Prep (`v23-rules-formulas.ts`, `meeting-prep.ts`, `MeetingPrepPanel.tsx`).** Enforced cross-record validation rules live on `PATCH /v1/objects/:slug/records/:id`, exposed evaluated `computed_formulas` (including `COUNT`/`SUM`/`AVG`/`MIN`/`MAX` rollups) on record context, added held-run release/dismiss/retry routes (`POST /v1/playbooks/runs/:id/{release,dismiss,retry}`), and launched editable CRM-first Meeting Prep briefs with learned rep corrections.
- **SQL Migration `0017_v23_kb_policies_exclusions_rules_prep.sql` (75 `FORCE RLS` tables), 74-Tool MCP, `/v1/llms-full.txt`, Zero-Dep Python SDK (`packages/sdk-python`), and Enhanced CLI.** Added nine `FORCE RLS` tables, 10 new MCP tools (74 total), 123+ OpenAPI paths, single-file `/v1/llms-full.txt`, zero-dependency Python 3.10+ SDK `archway-crm`, `--format json|jsonl|yaml|pretty` + `--transform` + `ask`/`fs` CLI commands, and the Wave 14 live Postgres 18 E2E suite.

## [2.2.0] - 2026-12-23

### Agent-Native Daily Driver Release: Grounded Ask & Act Revenue Agent, Zero-Entry Auto-Capture, Collaborative Inbox 2.0 with AI Copilot, SQL 0016 (66 FORCE RLS tables), and 64-Tool MCP

- **Grounded Ask & Act Revenue Agent (`packages/workers/src/revenue-agent-ask.ts`, `RevenueAgentDrawer.tsx`, `CrmAppFrame.tsx`, `apps/api/src/app.ts`).** Upgraded the AppFrame Revenue Agent drawer (`⌘J` shortcut plus contextual Ask buttons in `/today`, `/pipeline`, and `/records/[slug]/[id]`) to run `POST /v1/agent/ask`, `POST /v1/agent/ask/execute`, and `GET /v1/agent/ask/history` across RBAC-scoped live CRM data with anti-hallucination citation verification, canonical record links, and governed proposed actions (direct execution or queueing into `/today` Autopilot approvals).
- **Zero-Entry Contact & Company Auto-Capture (`packages/workers/src/auto-capture.ts`, `AutoCaptureQueueCard.tsx`, `TodayWorkspace.tsx`, `DirectoryView.tsx`).** Scans synced email, call, meeting, and booking activity to discover uncaptured external participants and domains while excluding internal domains and automated senders, scoring confidence (`0.70` to `0.96`), deduplicating against existing records, and letting operators accept singly or in high-confidence batches (`POST /v1/capture/suggestions/:id/accept`, `accept-batch`, `dismiss`) without resurrecting dismissed rows.
- **Collaborative Inbox 2.0 & 1-Click AI Copilot (`packages/workers/src/inbox-copilot.ts`, `InboxWorkspace.tsx`, `apps/api/src/app.ts`).** Added shared thread triage (`Open`, `Snoozed`, `Closed`, assignee routing, priority, and automatic durable-worker snooze wake-up), private internal team notes with `@mention` SSE notifications (`GET/POST /v1/inbox/threads/:threadKey/notes`), and one-click AI Copilot reply drafting (`POST /v1/inbox/threads/:threadKey/copilot-draft`) across four tones with strict internal-note non-leakage sanitization.
- **SQL Migration `0016_v22_ask_capture_inbox_collab.sql` (66 `FORCE RLS` tables), 64-Tool MCP & SDK v2.2.0.** Added `crm_agent_ask_sessions`, `crm_capture_suggestions`, `crm_inbox_thread_states`, and `crm_inbox_thread_notes` under fail-closed `FORCE ROW LEVEL SECURITY` with `crm_app` grants, expanded `crm_worker_heartbeats` with `snoozed_reopened` and `captures_found`, exposed seven new MCP tools (64 total), 103 OpenAPI paths, matching `@archwayai/crm-sdk` v2.2.0 methods, and the Wave 13 live Postgres 18 E2E suite.

## [2.1.0] - 2026-12-23

### Real-Time Operations & Sequence Control Release: Cadence Pause/Resume/Cancel, Template-Backed Enrollment, Live SSE Notifications, Complete RBAC Enforcement, Buyer Deal Room Live Sync, and Multi-Org Worker Heartbeats

- **Cadence Lifecycle Controls & Template-Backed Enrollment (`packages/workers/src/cadence-controls.ts`, `InboxWorkspace.tsx`, `DirectoryView.tsx`).** Added `POST /v1/cadences/:id/pause`, `POST /v1/cadences/:id/resume`, and `POST /v1/cadences/:id/cancel` with row-locked state-machine validation and an atomic status guard in `advanceRepCadenceStep` preventing in-flight step sends from overwriting concurrent pauses or cancels. Added saved Sequence Template pickers in `/inbox` and `/directory` bulk contact enrollment plus inline Pause, Resume, and Cancel controls in `/inbox`.
- **Real-Time SSE Notifications & Complete Event Triggers (`NotificationBell.tsx`, `apps/api/src/app.ts`).** Wired live `EventSource('/api/crm/events/stream')` updates with debounced refresh in `NotificationBell` and emitted `crm_notification_created` alongside new rep alerts for inbound buyer replies (`buyer_reply`), public bookings (`booking_created`), Deal Desk Autopilot proposals (`autopilot_queued`), and `@mentions` in Deal Room seller comments.
- **Complete Custom Human RBAC Enforcement (`rbac-surfaces.ts`, `workspace.ts`, `apps/api/src/app.ts`).** Added `filterAndMaskInboxThreads` with parent-record `owner_id` scoping on `GET /v1/inbox/threads` and `crm_list_inbox_threads`, plus row-scope and hidden-field enforcement on `GET /v1/forecast`, `GET /v1/analytics/attribution`, `POST /v1/analytics/pipeline-waterfall`, and Deal Room milestone/comment routes.
- **Buyer Deal Room 2.0 Live Refresh (`apps/portals`).** Added read-only `GET /api/quote-state/:token` and XSS-safe progressive-enhancement polling on `portals.crm.archwayai.com/q/:token` updating Buyer Q&A threads, Mutual Action Plan progress, and multi-signer badges live without page reload.
- **SQL Migration `0015_worker_heartbeats_and_org_discovery.sql` (62 `FORCE RLS` tables) & 57-Tool MCP.** Added `crm_worker_heartbeats` under `FORCE ROW LEVEL SECURITY`, `crm_discover_active_orgs()` for automatic multi-tenant worker org discovery, `GET /v1/workers/status`, `WorkerHealthCard` in `/governance`, `crm_manage_cadence_run` and `crm_get_worker_status` MCP tools (57 total), matching `@archwayai/crm-sdk` v2.1.0 methods, and the Wave 12 live Postgres 18 E2E suite.

## [2.0.0] - 2026-12-23

### Runtime Completion & Collaboration Release: Live IMAP/SMTP/CalDAV Vault Runtime, Full-Surface Custom RBAC, Direct Public HMAC Transcript Webhooks, Live Web & DNS Domain Enrichment, Rep Notifications, and Reusable Multi-Step Sequence Templates

- **Live IMAP/SMTP/CalDAV Vault Runtime (`packages/workers/src/imap-runtime.ts`, `packages/workers/src/oauth-broker.ts`, `apps/api/src/app.ts`).** Unseals AES-256-GCM `imap_smtp` vault credentials on demand with secret-redacted errors for live incremental IMAP mailbox sync (`POST /v1/mailboxes/:id/sync` and periodic worker sweeps), outbound SMTP send (`POST /v1/mailboxes/:id/send` and cadence step execution), and live CalDAV `REPORT` free-busy availability merging.
- **Full-Surface Custom Human RBAC Enforcement (`packages/contracts/src/rbac-surfaces.ts`, `packages/db/src/repository.ts`, `packages/db/src/search.ts`, `apps/api/src/app.ts`).** Enforces object access, `owned / team / all` row scope, and hidden-field masking across `GET /v1/pipelines/board`, `GET /v1/objects/:slug/records/:id/context`, `POST /v1/search/hybrid`, `GET /v1/today`, and `GET /v1/analytics/revenue` with recomputed scoped totals and anti-leak redaction.
- **Direct Zero-Middleware Public Per-Org HMAC Call Transcript Webhooks (`packages/workers/src/public-transcript-ingress.ts`, `apps/api/src/app.ts`, `TranscriptConnectorsPanel.tsx`).** Added `GET /v1/webhooks/transcripts/config` and `POST /v1/public/webhooks/transcripts/:orgId/:provider` with fail-closed per-org HMAC verification, deterministic attendee-email and company-domain open-deal matching, and `/today` review-card plus notification fallback for unmatched or ambiguous calls.
- **SSRF-Hardened Live Web & DNS Domain Enrichment (`packages/workers/src/live-domain-enricher.ts`, `packages/workers/src/enrichment.ts`).** Added real business-domain inspection over `node:https` with DNS-pinned public-IP validation (preventing private-IP SSRF and DNS rebinding), HTML metadata extraction, and MX/TXT stack fingerprinting wired into `enrichRecordWaterfall`.
- **Rep Notifications, `@mentions`, and Reusable Multi-Step Sequence Templates (`sql/0014_notifications_and_sequences.sql`, `CrmV20Repository`, `NotificationBell.tsx`, `SequenceTemplatesPanel.tsx`).** Added `crm_notifications` and `crm_sequence_templates` under `FORCE ROW LEVEL SECURITY` (61 total tables), automatic rep alerts for `@mentions`, buyer Deal Room Q&A, quote signatures, and transcript reviews, a top-bar Notification Bell, a reusable 1-to-10-step Sequence Template library in `/inbox` with live reply-rate metrics and `{{first_name}}` / `{{company_name}}` merge rendering, 55 MCP tools, matching `@archwayai/crm-sdk` methods, and the Wave 11 live Postgres 18 E2E suite.

## [1.9.0] - 2026-12-23

### Daily-Driver UX Release: Seller Deal Room 2.0 Controls, One-Click Deal Desk Autopilot, Inline Directory Grid & CSV Export, Self-Serve Transcript & IMAP/SMTP/CalDAV Setup, Unified Eval Console, and First-Run Checklist

- **Seller Deal Room 2.0 & Two-Way Inbox Q&A (`DealRoomSellerPanel.tsx`, `InboxWorkspace.tsx`, `deal-room-helpers.ts`).** Added a dedicated `Deal Room` tab on Deal Record 360 with one-click Enterprise Mutual Action Plan templates, inline milestone status controls, sequential Legal/Finance/Business multi-signer chain editor, and chronological Buyer/Deal Team Q&A replies. Added a `Deal Room Q&A` filter pill and direct Deal Room reply composer in `/inbox`.
- **One-Click Deal Desk Autopilot (`DealDeskAutopilotControls.tsx`, `Record360View.tsx`, `PipelineBoard.tsx`, `TodayWorkspace.tsx`).** Mounted `StaleDealRescueButton` directly on rotting deal cards across Pipeline, Today, and Record 360 (surfacing explicit consent-protection or Helpdesk P1 blocks) and `PricingCounterOfferDrawer` inside the Deal Quotes tab with simulated discount ceilings and Action Ledger gate links.
- **Directory Inline Cell Editing, Filtered CSV Export & Bulk Cadence Enrollment (`DirectoryView.tsx`, `directory-inline-csv.ts`).** Added double-click/pencil inline editing for amount, ARR, close date, stage, owner, lifecycle stage, and title (enforcing RBAC and Rust Stage-Gate rules with clean revert on rejection), RFC-4180 formula-neutralized CSV export of filtered views, and bulk cadence enrollment for contacts with consent/missing-email skip counts.
- **Self-Serve Transcript Connectors, Sealed IMAP/SMTP/CalDAV Setup & Unified Eval Console (`GovernanceView.tsx`, `AgentEvalBenchPanel.tsx`, `TranscriptConnectorsPanel.tsx`, `ImapCaldavConnectorCard.tsx`, `TodayOnboardingChecklist.tsx`).** Added `sql/0013_imap_caldav_vault_provider.sql` and `POST /v1/mailboxes/imap` sealing generic IMAP/SMTP/CalDAV credentials into the AES-256-GCM vault with SSRF host validation, dry-run MEDDPICC preview on `POST /v1/webhooks/transcripts/:provider` when `deal_id` is omitted, a consolidated Eval and Promotion Console (removing the duplicate Governance eval card and adding starter-agent creation plus live AI vs rules comparison), and a dismissible 3-step onboarding checklist on `/today`.

## [1.8.0] - 2026-12-23

### Autonomous Deal Desk Autopilot, 5-Provider Call Transcript MEDDPICC Connectors, Buyer Deal Room 2.0, Live Estate Revenue Graph Signals, and Agent Replay & Promotion Console

- **Postgres 18 migration `0012_deal_room_map_and_evals.sql` (59 `FORCE RLS` tables).** Added `crm_deal_room_milestones`, `crm_deal_room_comments`, `crm_quote_signers`, and `crm_agent_eval_runs` under `FORCE ROW LEVEL SECURITY` with least-privilege `crm_app` grants and `'buyer'` actor kind support on `crm_activities`.
- **Buyer Deal Room 2.0 (`apps/portals`, `CrmDealRoomRepository`).** Upgraded `portals.crm.archwayai.com/q/:token` with interactive Mutual Action Plans (enforcing buyer vs seller milestone ownership), live Buyer Q&A threading synced atomically into `/inbox`, sequential Legal/Finance/Executive multi-signer e-sign (`POST /v1/public/quotes/:token/accept`), email/org scrubbing on public responses, and structured post-sign Estate handoff envelopes for Archway Subscriptions, Commerce, and Helpdesk.
- **Autonomous Deal Desk Autopilot & 5-Provider Call Transcript MEDDPICC Connectors (`packages/workers`).** Added `POST /v1/autopilot/pricing-objection` (policy discount ceilings + memory citations + `/today` approval cards), `POST /v1/autopilot/stale-deal-rescue` (zero-lag opt-out compliance block), and `POST /v1/webhooks/transcripts/:provider` supporting HMAC-verified Granola, Fireflies, Zoom, Google Meet, and Recall.ai transcripts with verbatim-cited MEDDPICC memory extraction and Stage-Gate auto-fill proposals.
- **Live Estate Revenue Graph Signals & Agent Eval Promotion Bench (`apps/app`, `CrmEstateEvalRepository`).** Added `GET /v1/estate/signals` and [EstateSignalsCard.tsx](apps/app/src/components/EstateSignalsCard.tsx) on Record 360 surfacing Commerce GMV, Subscription MRR/risk, Campaign touches, and automatic upsell blocking on open Helpdesk P1 tickets. Added `GET/POST /v1/agents/eval/runs`, [AgentEvalBenchPanel.tsx](apps/app/src/components/AgentEvalBenchPanel.tsx) in `/governance`, and strict server-side promotion gate enforcement on `PATCH /v1/agents/principals/:id` (`100%` opt-out safety with `>=1` opt-out case, `0` stage-gate violations, `>=85%` accuracy).
- **52-Tool MCP, Full SDK Parity, and Wave 10 Live Postgres 18 E2E Suite.** Added `crm_get_estate_signals`, `crm_manage_deal_room`, `crm_run_deal_desk_autopilot`, and `crm_ingest_provider_transcript` (52 MCP tools), matching `@archwayai/crm-sdk` methods, and `apps/api/test/wave10-v18-live-pg.test.mjs`.

## [1.7.0] - 2026-12-23

### Visual AND/OR Filter Builder, Record Grouping, Calendar View, Custom Human RBAC, Declarative Playbook Rules, Custom Report Widgets, and IMAP/SMTP/CalDAV Adapter

- **Visual `AND/OR` Filter Chip Builder, `Group By`, and Calendar View (`apps/app`).** Added [DirectoryFilterBuilder.tsx](apps/app/src/components/DirectoryFilterBuilder.tsx), [DirectoryCalendarView.tsx](apps/app/src/components/DirectoryCalendarView.tsx), and [directory-filter-ast.ts](apps/app/src/lib/directory-filter-ast.ts) wired into `DirectoryView.tsx`. Emits exact Rust `crm-kernel` `FilterNode` ASTs, supports collapsible `Group By` accordions with counts and per-currency totals, renders a Monday-first responsive Calendar view, and persists filters, grouping, and calendar layouts inside Saved Views (`crm_views`).
- **Postgres 18 migration `0011_rbac_rules_widgets.sql` (55 `FORCE RLS` tables) & Declarative Custom Human RBAC.** Added `crm_role_policies`, `crm_playbook_rules`, and `crm_report_widgets` under `FORCE ROW LEVEL SECURITY` with least-privilege `crm_app` grants. Enforces object access, hidden field masking (including nested custom fields and analytics anti-probing), read-only field write rejection, and `owned / team / all` row scoping across record CRUD and analytics endpoints, with a Roles & RBAC Studio tab under `/catalog`.
- **Declarative Playbook Rules (`When -> If Filter AST -> Do Action`) & Custom Report Widgets (`/reports`).** Added `GET/POST/DELETE /v1/playbook-rules`, `GET/POST/DELETE /v1/reports/widgets`, and bounded zero-raw-SQL `POST /v1/analytics/query` backed by `CrmV17Repository` and `evaluateCustomPlaybookRules`, plus the Custom Widget Builder on `/reports` and the Rule Builder with a 1-click "Open in Archway Flows" link in `/catalog`.
- **SSRF-Hardened Generic IMAP / SMTP / CalDAV Protocol Adapter (`@archwayai/crm-mail`).** Added zero-dependency `ImapSmtpMailboxAdapter`, `SmtpMailTransport`, and `CalDavCalendarAdapter` with strict DNS-resolution and IPv4/IPv6 SSRF host blocking, CRLF injection guards, incremental `uid:<n>` privacy-tier mailbox sync, STARTTLS/SMTPS transport, and CalDAV `REPORT` Free-Busy window parsing.
- **48-Tool MCP & Full SDK Parity + Wave 9 Live Postgres 18 E2E Suite.** Added `crm_run_custom_analytics`, `crm_list_rbac_policies`, and `crm_list_playbook_rules` (48 MCP tools), matching `@archwayai/crm-sdk` methods, and `apps/api/test/wave9-v17-live-pg.test.mjs`.

## [1.6.0] - 2026-12-23

### Buyer Portal Signed Document Downloads, 45-Tool Agent MCP & SDK Parity, Root `llms.txt` Proxy, and Wave 8 Live Postgres 18 FORCE RLS E2E Suite

- **Signed Public Buyer Deal-Room Document Downloads.** Added `GET /v1/public/quotes/:token/documents/:docId/download` backed by `getSharedDealDocumentBlob` (enforcing `FORCE RLS`, exact quote-to-deal ownership, and `share_with_buyer_portal = true`). Added the Astro SSR proxy `/api/quote-doc/:token/:docId` and clickable **Download** / **Open Link** actions in the Buyer Quote Portal (`apps/portals/src/pages/q/[token].astro`), plus a `/llms.txt` proxy route so both `https://api.crm.archwayai.com/llms.txt` and `https://portals.crm.archwayai.com/llms.txt` return `HTTP 200 text/plain`.
- **45-Tool Agent MCP & Full `@archwayai/crm-sdk` Parity.** Expanded MCP from 40 to 45 tools with `crm_list_saved_views`, `crm_scan_duplicates`, `crm_list_inbox_threads`, `crm_manage_email_templates` (including deterministic `{{variable}}` rendering), and `crm_get_revenue_report`. Added matching typed methods (`listViews`, `saveView`, `deleteView`, `scanDuplicates`, `mergeRecords`, `listInboxThreads`, `listEmailTemplates`, `saveEmailTemplate`, `deleteEmailTemplate`, `getRevenueAnalytics`, `getAttribution`, `uploadDealDocument`, `downloadDealDocument`) in `@archwayai/crm-sdk`.
- **Wave 8 Live Postgres 18 `FORCE RLS` Cross-Tenant E2E Suite (`apps/api/test/wave8-live-pg.test.mjs`).** Added live Postgres 18 end-to-end tests running under least-privilege `crm_app` covering signed `reply+` ingestion, Saved Views, Rust fuzzy duplicate scans + atomic `winning_fields` merges, `0009_email_templates`, Unified Team Inbox threads, `0010_document_blobs` upload/download, signed buyer portal document downloads (allowing shared docs and rejecting private docs), and strict cross-tenant isolation proving Org B cannot read or download Org A's views, templates, inbox threads, or binary blobs.

## [1.5.0] - 2026-12-23

### Executive Revenue Reports Dashboard, Direct Deal-Room File Uploads, and Manifest V3 Chrome Clipper

- **Visual Revenue Analytics Dashboard (`/reports`).** Added `ReportsDashboardView.tsx` and `/reports`, wired into the Daily Driver sidebar, `Cmd+K` Command Bar, and Console manifest. Renders executive KPI cards (`Open Pipeline`, `Weighted Pipeline`, `Closed Won`, `Win & Quote Acceptance Rate`), a proportional Stage Conversion Funnel, a stacked quarterly Forecast Mix & Rep Quota Attainment leaderboard with fiscal quarter picker, Multi-Touch Channel Attribution bars, 1-click pipeline snapshot capture, and NDJSON export.
- **Postgres 18 migration `0010_document_blobs.sql` (50 `FORCE RLS` tables) & Direct Deal-Room Uploads.** Added tenant-isolated binary blob storage (`crm_document_blobs`, up to 5 MiB per file, SHA-256 ETag, `nosniff`, `FORCE ROW LEVEL SECURITY`) with `POST /v1/objects/:slug/records/:id/documents/upload` and `GET /v1/documents/:id/download`. Upgraded the Record 360 Documents tab with direct file upload and 1-click download, and upgraded the Next.js API proxy to stream binary responses (`ArrayBuffer`) cleanly.
- **Manifest V3 Chrome Clipper (`extensions/chrome-clipper/`).** Added a zero-dependency Apache-2.0 Chrome/Arc browser extension capturing LinkedIn profiles and company websites directly into Archway CRM Contacts and Companies via scoped API keys.

## [1.4.0] - 2026-12-23

### Unified Team Inbox, Email Templates, Sequence Builder, and Visual Data Model & Stage-Gate Studio

- **Postgres 18 migration `0009_email_templates.sql` (49 `FORCE RLS` tables).** Added `crm_email_templates` under `FORCE ROW LEVEL SECURITY` with least-privilege `crm_app` grants and `GET/POST/DELETE /v1/email-templates`, plus `extractTemplateVariables` and `renderTemplateVariables` in `@archwayai/crm-contracts`.
- **Unified Team Inbox (`GET /v1/inbox/threads` and `/inbox`).** Added `InboxWorkspace.tsx` and `/inbox` wired into the Daily Driver sidebar, `Cmd+K` Command Bar, and Console manifest. Groups inbound and outbound email activities by CRM record with All/Inbound/Outbound filters, chronological thread playback, inline template insertion, and consent-checked Reply-To sending.
- **Reusable Email Templates and Multi-Step Sequence Builder (`/inbox`).** Added live `{{variable}}` merge-preview template authoring plus an interactive multi-step Sequence Enrollment Builder wired to `GET /v1/cadences`, `POST /v1/cadences/enroll`, and 1-click `POST /v1/cadences/:id/advance`.
- **Visual Data Model, Pipeline Stage-Gate, and Playbook Studio (`/catalog`).** Added `WorkspaceStudioPanel.tsx` as two new tabs under `/catalog` (`Data Model & Stages` and `Playbooks`). Admins can create Custom Objects, add typed Custom Fields, inspect and add Pipeline Stages with rotting SLAs and Action Ledger warrant gates (compiled straight into `archway.crm.config.v1` via `PUT /v1/config`), and inspect built-in Playbook triggers and run history.

## [1.3.0] - 2026-12-23

### Saved Views, inline spreadsheet editing, column picker, CSV export, bulk enrichment, and side-by-side duplicate merge

- **Saved Views CRUD (`GET/POST/DELETE /v1/views`) and UI bar.** Exposed `crm_views` under `FORCE ROW LEVEL SECURITY` to save named Directory filters, column visibility layouts, and sort configurations per object. Added one-click Saved View chips, inline save form, and view deletion in `DirectoryView.tsx`.
- **Inline cell editing, column visibility toggles, sorting, and CSV export.** Click any editable Directory cell (owner, status, amount, close date, industry, ARR, lifecycle, title, consent, or custom object fields) to edit inline with optimistic `PATCH` persistence and rollback on rejection. Added a `Columns` visibility picker, clickable sort headers, RFC-4180 `Export CSV` downloads, and bulk `Enrich Selected` in the selection toolbar.
- **Duplicate Hygiene Scanner (`GET /v1/objects/:slug/duplicates`) and Side-by-Side Merge UI.** Added pairwise Rust `crm-kernel` fuzzy deduplication scanning over active companies and people, extended `POST /v1/objects/:slug/merge` with atomic whitelisted `winning_fields` overrides, and added `DuplicateMergeDialog.tsx` with field-level radio winner pickers and swap-winner controls.

## [1.2.1] - 2026-12-23

### Closed-loop signed Reply-To buyer email ingestion via Cloudflare Email Routing

- **RFC-5321-safe signed Reply-To codecs (`@archwayai/crm-mail`).** Added `buildSignedRecordReplyTo` and `verifySignedRecordReplyTo` encoding full UUIDs and HMAC-SHA256 tags in case-insensitive base32 (`<= 62` char local-parts for standard org IDs) while keeping `verifySignedReplyTo` backward-compatible. Updated outbound quote, proposal, and Record 360 emails to emit tenant-scoped signed `reply+` addresses.
- **HMAC-verified `POST /v1/mail/inbound/reply` webhook.** Added `inboundReplyWebhookSchema` and `POST /v1/mail/inbound/reply` (documented in OpenAPI 3.1 alongside `/v1/mail/inbound/bcc`). Verifies the `reply+` HMAC signature before database access, resolves target Deal/Quote/Proposal/Record under `FORCE RLS`, logs inbound buyer emails on the Record 360 timeline, emits `crm_email_received`, and triggers `processInboundReplyIntent` for immediate opt-out enforcement and governed `/today` proposals.
- **Dual-route Cloudflare Email Worker (`workers/bcc-router`).** Extended `archway-crm-bcc-router` to route both `bcc+` (`POST /v1/mail/inbound/bcc`) and `reply+` (`POST /v1/mail/inbound/reply`) via Cloudflare subaddressing on `inbound.crm.archwayai.com`.

## [1.2.0] - 2026-12-23

### Interactive CPQ Quote Builder, Pipeline drag-and-drop, Directory bulk actions, and Catalog & Settings UI

- **Interactive CPQ Quote Builder on Record 360.** Added `CpqQuoteBuilder.tsx` inside the Deal Record 360 Quotes tab. Reps and operators pick catalog SKUs or custom line items, select regional price books and target currencies, see live volume-tier savings and BigInt FX conversion from `POST /v1/quotes/price-preview`, and create deal-synced draft quotes in integer cents.
- **Pipeline Kanban drag-and-drop.** Added native HTML5 drag-and-drop (`draggable` deal cards, drag handles, stage drop-target highlights) to `PipelineBoard.tsx`. Dropping a card onto another stage enforces Stage-Gate `422` remediation prompts and Action Ledger `403` approval warrants identically to click moves.
- **Directory multi-select bulk actions.** Added select-all and per-row selection checkboxes plus a contextual bulk toolbar to `DirectoryView.tsx` for Deals, Companies, People, and Custom Objects. Operators can batch-assign owners, update lifecycle/consent/deal status, add selected records to Curated Lists, or archive with inline confirmation.
- **Catalog, Price Books, FX Rates, and Calendar Settings UI (`/catalog`).** Added `CatalogSettingsView.tsx` and `/catalog`, wired into the `Controls` sidebar navigation, `Cmd+K` Command Bar, and `console-app.manifest.json`. Operators manage catalog SKUs and volume tiers, regional price books, integer `rate_micros` FX pairs, and rep booking calendar working hours directly from the UI.

## [1.1.0] - 2026-12-23

### Sealed OAuth 2.0 rep connectors, live external calendar Free-Busy, 40-tool MCP, and 1-click buyer portal share links

- **Postgres 18 migration `0008_oauth_sealed_vault.sql` (48 `FORCE RLS` tables).** Added `crm_oauth_sealed_bindings` and `crm_oauth_states` under `FORCE ROW LEVEL SECURITY` with least-privilege `crm_app` grants. Zero plaintext third-party tokens exist in Postgres; OAuth bundles are sealed in AES-256-GCM authenticated ciphertext bound via AAD to `(org_id, binding_ref, provider, account_email)` under `CRM_VAULT_MASTER_KEY`.
- **Live Google Workspace and Microsoft 365 OAuth 2.0 PKCE + token broker.** Added `packages/mail/src/oauth.ts`, `packages/mail/src/calendar.ts`, `packages/db/src/oauth-vault.ts`, and `packages/workers/src/oauth-broker.ts` supporting `vault:` sealed bindings (with automatic refresh rotation and revocation), `connect:` Archway Connect token brokerage, and `env:` references. Upgraded `GmailWorkspaceAdapter.sync` for real Gmail API v1 history and metadata hydration, and wired real `GoogleCalendarAdapter` and `Microsoft365CalendarAdapter` Free-Busy + conference event creation into public booking portals and `crm-worker`.
- **Integrations API, 40-tool MCP, and SDK parity.** Added `GET /v1/integrations/status`, `POST /v1/oauth/:provider/start`, `GET /v1/oauth/:provider/callback`, and `POST /v1/oauth/bindings/revoke`; returned full `portal_url` on `POST /v1/portals/tokens`; expanded MCP to 40 tools with `crm_list_integrations` and `crm_sync_mailbox`; updated `@archwayai/crm-sdk`, OpenAPI 3.1, Agent Card, `llms.txt`, and `agent-pack` digests.
- **One-click Buyer Portal Share Links and Governance Connectors UI.** Added 1-click **Share Quote Room** on every Record 360 quote card, **Share Booking** in the Record 360 header, and **Share Intake Link** in Directory, plus the **Rep Mailboxes, Calendars & OAuth Connectors** panel on `/governance` (1-click Google/Microsoft OAuth connect, signed Cloudflare BCC generation/copy, manual mailbox sync, and binding revocation). Polished `apps/portals` copy and live Google/Microsoft calendar confirmation links, and added `/healthz` to `workers/bcc-router`.

## [1.0.0] - 2026-12-23

### Multi-agent company operations, 38-tool MCP parity, TypeScript SDK, and local stdio bridge

- **Postgres 18 migration `0007_multi_agent_coordination.sql` (46 `FORCE RLS` tables).** Added `crm_agent_leases` (atomic per-record mutual exclusion with `409 RECORD_LEASE_HELD` remediation) and `crm_agent_runs` (shared cross-bot trace and handoff feed emitting `crm_agent_handoff` SSE/webhook events) under `FORCE ROW LEVEL SECURITY`.
- **Multi-agent REST API and Governance visibility.** Added `GET/POST /v1/agents/leases`, `POST /v1/agents/leases/release`, `DELETE /v1/agents/leases/:objectSlug/:recordId`, and `GET/POST /v1/agents/runs`, plus Active Record Leases (with admin force-release) and Cross-Bot Runs & Handoffs cards on `/governance`.
- **Full 38-tool MCP parity and 6 live resources.** Added `crm_claim_record`, `crm_release_record`, `crm_log_handoff`, `crm_list_agent_runs`, `crm_list_catalog_and_calendars`, `crm_manage_list_entry`, `crm_enroll_cadence`, and `crm_manage_documents`, plus the `crm://agents/runs` resource.
- **`@archwayai/crm-sdk` and `archway-crm mcp-stdio`.** Added zero-dependency `packages/sdk` (`createCrmClient` with automatic `Idempotency-Key` retries, agent budget tracking, and `verifyArchwayWebhookSignature`) and `archway-crm mcp-stdio` in `packages/cli` for local MCP desktop and CLI runners.

## [0.9.0] - 2026-12-23

### Universal agent connectivity for OpenClaw, Hermes, Grok Bot, Eve, and the Archway Estate

- **Zero-config agent discovery.** Added `apps/api/src/agent-discovery.ts` serving A2A Agent Cards at `GET /v1/agent-card.json` and `GET /.well-known/agent-card.json`, plus plain-text `GET /v1/llms.txt` advertising MCP endpoints, auth schemes, client profiles, budget headers, and safety invariants.
- **30-tool MCP server and shadow-mode proposal inbox.** Expanded `/v1/mcp` from 25 to 30 tools with `crm_create_record`, `crm_update_record`, `crm_queue_proposal`, `crm_price_quote_preview`, and `crm_list_playbooks`, plus `POST /v1/agent-proposals` so external agents (even in `shadow_mode`) can push reviewable approval cards straight into the operator `/today` inbox.
- **Retry-safe idempotency, budget headers, compact projections, and self-healing errors.** Added per-org `Idempotency-Key` replay protection (`X-Idempotent-Replayed`, `409 IDEMPOTENCY_KEY_REUSED`), live `X-Agent-Mutations-Limit` and `X-Agent-Mutations-Remaining` response headers, `compact: true` and `fields` query projections, `GET /v1/objects/:slug/records/:id/360?compact=1`, and structured `error.remediation` hints.
- **One-click Connect Agent templates on `/governance`.** Added copy-ready client setup snippets (`OpenClaw / Hermes / MCP`, `Grok Bot / REST`, `Eve / Proposal Inbox`, and `Archway Estate`) on `/governance`, synced `agent-pack/permissions.json`, `agent-pack/AGENTS.md`, `agent-pack/archway.manifest.json`, `console-app.manifest.json`, and OpenAPI 3.1 to `0.9.0`.

## [0.8.3] - 2026-12-23

### Full Record 360 CRUD, linking, and soft-archive

- **Edit Record 360 modal.** Added `EditRecordDialog.tsx` supporting Contacts (including `consent_state` and company reassignment), Companies (including `currency`, `arr_cents`, and lifecycle stage), Deals (amount, currency, close date, status, company, primary contact), and Custom Objects. Extended `CrmRepository.updateRecord` to persist `company.currency` and `person.consent_state` with immutable field diffs.
- **Link and unlink records UI.** Added `LinkRecordDialog.tsx` and 1-click unlink controls (`DELETE /v1/records/links/:id` via `CrmRepository.deleteLink`) for Deal Buying Committee stakeholders, Contact-to-Company and Contact-to-Deal associations, Company contacts and deals, and Custom Object links.
- **Fail-closed soft-archive API and UI.** Added `CrmRepository.archiveRecord`, `DELETE /v1/objects/:slug/records/:id` (blocking `read_only` roles and autonomous agent principals with `403`, recording `record.archived` audit events, and emitting `crm_record_archived`), and the Archive confirmation dialog on Record 360.
- **OpenAPI 3.1 and version sync.** Documented `GET/PATCH/DELETE /v1/objects/{slug}/records/{id}` and `POST/DELETE /v1/records/links` in `/v1/openapi.json` and `/v1/docs`; aligned all runtime and package versions to `0.8.3`.

## [0.8.2] - 2026-12-23

### Interactive OpenAPI explorer, record creation UI, and OSS self-host polish

- **Create Contact, Company, Deal, and Custom Object UI.** Added `CreateRecordDialog.tsx` wired across four entry points: the global `+ New` primary action in `CrmAppFrame`, contextual `+ New Contact / Company / Deal / <Custom Object>` buttons in `DirectoryView`, `+ New Deal` in `PipelineBoard`, and quick-create items in `Cmd+K` (`CommandBar`). Includes live company/contact/pipeline lookups, integer-cents currency fields, dynamic custom object field rendering, clean `409 DUPLICATE_RECORD` handling on unique email/domain conflicts, and preview-mode support.
- **Self-contained `/v1/docs` API explorer.** Added `apps/api/src/docs-html.ts` serving an offline-safe, zero-CDN interactive OpenAPI 3.1 explorer at `GET /v1/docs` (with `GET /docs` redirect to `/v1/docs` and `docsPath` in `console-app.manifest.json`). Fetches `/v1/openapi.json` live, supports tag filtering, search, in-memory Bearer or scoped agent key (`acrm_ag.<org>.<hex>`) authentication, editable JSON bodies, live "Try it" execution, and `curl` generation under strict CSP with zero `innerHTML` sinks.
- **Single-host Docker Compose worker and one-command bootstrap.** Added `crm-worker` (`deploy/Dockerfile.worker`) and optional AI gateway and settlement webhook variables to `deploy/docker-compose.prod.yml`, fixed Postgres 18's `/var/lib/postgresql` volume mount, and added executable `deploy/single-host/up.sh` (`--seed` optional) to generate mode-`0600` local secrets, run fail-closed `0001..0006` migrations inside the container, and start the full stack without local Node.js.
- **Deployment docs and version sync.** Updated `deploy/DEPLOY.md` and `README.md` to cover all 44 `FORCE RLS` tables, `crm-worker`, `/v1/docs`, and one-command self-hosting; aligned all runtime and package versions to `0.8.2`.

## [0.8.1] - 2026-12-23

### Production launch polish

- **Verified payment settlement webhook.** Added `POST /v1/commerce/payments/webhook` with HMAC-SHA256 timestamped signature checks (`x-archway-signature`, 5-minute replay window, `timingSafeEqual`) and `CrmRevenueRepository.confirmQuotePaymentSettlement` (`SELECT ... FOR UPDATE`, exact amount and currency verification, idempotent `pending` to `paid` transition, and single `crm_quote_paid` emission).
- **DigitalOcean durable worker.** Added `crm-worker` (`deploy/Dockerfile.worker`, `crm_app` role) to `deploy/do-app.yaml` for periodic webhook retries, rotting-deal sweeps, mailbox syncs, and cadence steps.
- **Forecast quarter selector and Console manifest.** Added a fiscal quarter picker (`2026-Q4` through `2027-Q4`) to `/pipeline` Forecast and added `openapiPath` plus `deepLinks.governance` to `console-app.manifest.json`.

## [0.8.0] - 2026-12-23

### Enterprise B2B and agent-first release (migration 0006, 44 FORCE RLS tables)

- **Outbound signed webhooks and OpenAPI 3.1.** Added `crm_webhook_subscriptions` and `crm_webhook_deliveries` with per-subscription HMAC-SHA256 keys (`whsec_...`), SSRF/redirect/DNS blocking, retry backoff, dead-letter storage, 1-click replay (`POST /v1/webhooks/deliveries/:id/replay`), and public `GET /v1/openapi.json`.
- **Agent principals, autonomy ladders, and kill switch.** Added `crm_agent_principals` with org-encoded keys (`acrm_ag.<org>.<hex>`) verified under `FORCE RLS`, per-agent tool allowlists, hourly mutation caps, `shadow_mode` guards on REST and MCP, graduation counters, and `POST /v1/agents/kill-switch` (`403 AGENT_KILLED`).
- **25-tool MCP server with resources and prompts.** Added `crm_get_forecast`, `crm_list_deal_memories`, `crm_add_deal_memory`, and `crm_enrich_record`, plus `resources/list`, `resources/read` (5 `crm://*` resources), `prompts/list`, and `prompts/get` (4 prompts).
- **Forecasting, quotas, attribution, CPQ, FX, and buyer checkout.** Added `crm_rep_quotas`, `crm_deal_attribution_touches`, `crm_products`, `crm_price_books`, and `crm_fx_rates` with BigInt FX and volume-tier pricing (`POST /v1/quotes/price-preview`), largest-remainder attribution (`GET /v1/analytics/attribution`), the `/pipeline` Forecast tab, and idempotent buyer settlement intents (`POST /v1/public/quotes/:token/checkout`).
- **Calendars, inline email, document vault, enrichment, and memory.** Added `crm_calendar_connections` with DST-aware `/v1/public/bookings/:token/slots`, consent-checked Record 360 1:1 email sending, `crm_deal_documents` shared into Buyer Quote Rooms, `crm_account_memories` indexed in Hybrid RRF Search, and waterfall domain plus AI enrichment.
- **Durable worker, playbooks, reply evals, Cloudflare BCC worker, and Governance UI.** Added `packages/workers/src/runner.ts`, idempotent playbooks (`crm_playbook_runs`), deterministic versus live AI reply evaluations (`POST /v1/agents/eval` and `archway-crm eval`, 100% opt-out compliance gate), `workers/bcc-router/`, and `/governance`.

## [0.4.0] - 2026-12-23

### Universal AI Gateway / Frontier LLM Agent Routing (with Multi-Provider Failover & Deterministic Fallback)
- **Zero-Dependency AI Gateway Client (`packages/workers/src/ai-gateway.ts`)**: Added `HttpCrmAiClient`, `FailoverCrmAiClient`, and `resolveCrmAiClientFromEnv()` supporting **Neon AI Gateway** (`NEON_AI_GATEWAY_BASE_URL` + `NEON_AI_GATEWAY_TOKEN`), **OpenAI / OpenAI-compatible gateways** (`CRM_AI_GATEWAY_URL` + `CRM_AI_GATEWAY_API_KEY` or `OPENAI_API_KEY`), **Google Gemini** (`GEMINI_API_KEY` via `x-goog-api-key` header + native JSON mode), and **Anthropic** (`ANTHROPIC_API_KEY` native Messages API) with 12s AbortSignal timeouts and automatic multi-provider failover.
- **All 4 CRM Agents Upgraded with Grounded LLM Synthesis & Compliance Invariants (`packages/workers`)**:
  - **Reply-Intent Classification Agent (`classifyBuyerReplyWithAi` / `processInboundReplyIntent`)**: Enforces deterministic opt-out compliance FIRST (an LLM can never suppress an explicit unsubscribe/opt-out), derives risk tier & Action Ledger gating deterministically from classified intent, enriches headlines/rationales/draft replies via LLM when configured, and records `ai_provider`/`ai_model` provenance.
  - **Transcript-to-CRM (`processTranscriptToCrm`)**: Extracts grounded summaries, prioritized action items, objections, and budget/stage/quote cues via LLM with transparent deterministic fallback.
  - **Pre-Meeting Brief (`assembleMeetingBrief`)**: Synthesizes concise executive summaries and sharp talking points strictly grounded in 360 CRM & Estate facts (Commerce, Subscriptions, Helpdesk).
  - **`ai_magic` Fields (`evaluateAiMagicFields`)**: Evaluates declarative `ai_magic` fields using each field's `formula_expr` prompt hint with automatic deterministic fallback.
- **Live Health & Provenance Observability (`apps/api`, `apps/app`, `deploy/do-app.yaml`)**: Exposed active AI provider & model status on `GET /healthz`, surfaced model provenance tags on `/today` Reply-Intent Decision Cards, and aligned all runtime versions (`api`, `app`, `portals`, `mcp`, `agent-pack`) to `0.4.0`.

## [0.3.1] - 2026-12-23

### Live Production QA Polish, Agent-Pack Sync & Version Alignment
- **Clean Unauthenticated Console SSO Sign-In View (`apps/app/src/app/layout.tsx`)**: Replaced the wrapped app-shell sign-in gate (which previously showed `"Organization unavailable"` and unauthenticated top-bar controls) with a dedicated full-viewport Warm Stone & Ink sign-in screen displaying `Archway CRM`, OAuth 2.1 PKCE CTA, and Postgres 18 `FORCE RLS` footer.
- **Console App Manifest Deep Links (`console-app.manifest.json`)**: Aligned `deepLinks` to canonical singular Directory routes (`/directory/deal`, `/directory/company`, `/directory/person`, `/directory/lists`).
- **Agent-Pack & Docs Sync (`agent-pack/`, `README.md`, `deploy/DEPLOY.md`)**: Updated `agent-pack/permissions.json`, `agent-pack/AGENTS.md`, and `agent-pack/archway.manifest.json` (with recomputed SHA-256 digests) to cover all **21** `v0.3.x` MCP tools and the exact 3 Action-Ledger-gated tools (`crm_issue_quote`, `crm_advance_deal_stage`, `crm_propose_merge`); synced `README.md` and `deploy/DEPLOY.md` to all 34 tenant-isolated tables across `0001..0005` and live production URLs.
- **Unified Runtime Version Alignment**: Aligned `apps/api` (`/healthz`), `apps/app` (`/api/health`), `apps/portals` (`/api/health`), and `packages/mcp` (`initialize` `serverInfo.version`) to `0.3.1`.

## [0.3.0] - 2026-12-23

### Autonomous Reply-Intent Agent, Hybrid Search (RRF) & Zero-Write Simulation Sandbox
- **Autonomous Deal-Room & Reply-Intent Classification Agent (`packages/workers`, `packages/db`, `apps/api`, `apps/app`)**:
  - Added additive Postgres 18 migration `sql/0005_agent_proposals_and_search.sql` creating `public.crm_agent_proposals` under fail-closed `FORCE ROW LEVEL SECURITY` (`crm_app`) with automatic `crm_app` table grants.
  - Added deterministic Buyer Reply-Intent Classifier (`classifyBuyerReplyIntent` / `processInboundReplyIntent`) supporting 6 canonical intents (`unsubscribe_optout`, `ready_to_sign`, `pricing_objection`, `procurement_handoff`, `timeline_delay`, `general_question`) with discount/Net-terms/PO/stakeholder extraction and draft reply generation.
  - Zero-lag compliance: `unsubscribe_optout` immediately flips `crm_people.consent_state = 'withdrawn'`, halts active `crm_cadence_runs` (`stopped_consent`), writes an immutable audit event, and emits `crm_consent_optout_enforced`.
  - Auto-triggered on inbound `POST /v1/mail/inbound/bcc` and `POST /v1/mailboxes/:id/sync`, exposed via `POST /v1/agents/classify-reply`, `GET /v1/agent-proposals`, `POST /v1/agent-proposals/:id/decide`, and rendered live as governed `<DecisionCard />` cards on `/today`.
- **Tenant-Isolated Hybrid Search with Reciprocal Rank Fusion (`packages/db`, `apps/api`, `apps/app`)**:
  - Added `pg_trgm` and `tsvector` GIN indexes across companies, people, deals, activities/transcripts, and quotes in `0005_agent_proposals_and_search.sql`.
  - Added `POST /v1/search/hybrid` combining PostgreSQL 18 `ts_rank_cd` FTS + `pg_trgm` `word_similarity` + deterministic 128-dim L2-normalized semantic cosine similarity via Reciprocal Rank Fusion (RRF) inside a single `BEGIN READ ONLY` `FORCE RLS` transaction.
  - Wired live debounced hybrid search directly into `Cmd+K` (`CommandBar.tsx`) with instant keyboard navigation to any Deal, Company, Person, Quote, or Activity.
- **Zero-Write Agent Simulation & Dry-Run Sandbox (`packages/db`, `packages/mcp`, `apps/api`, `apps/app`)**:
  - Added `POST /v1/agents/simulate` (`stage_move`, `quote_issue`, `merge`) executing strictly inside `BEGIN READ ONLY` with exact Rust/WASM `crm-kernel` Stage-Gate Blueprints, integer-cents weighted forecast deltas, dedupe blast radius, live Action Ledger `?dryRun=true` policy evaluation (`HttpActionLedgerClient.dryRun`), and RFC 8785 `simulation_digest`.
  - Added inline **Simulate impact** button to `/pipeline` `422` and `403` callouts.
- **21-Tool Risk-Tiered Governed MCP Server (`packages/mcp`)**:
  - Expanded `/v1/mcp` from 18 → **21 tools** (`version: 0.3.0`), adding `crm_hybrid_search` (read-only), `crm_simulate_action` (read-only), and `crm_classify_reply_intent` (audited write).

## [0.2.0] - 2026-12-23

### Agent-First Governance & Full 18-Tool MCP Server
- **18 Risk-Tiered MCP Tools (`packages/mcp`, `POST /v1/mcp`)**: Expanded `/v1/mcp` from 6 to **18 typed tools** across 3 explicit risk tiers with MCP tool annotations (`readOnlyHint`, `idempotentHint`, `destructiveHint`, `requiresActionLedgerWarrant`):
  - **9 Read-Only Intelligence Tools**: `crm_query_records`, `crm_get_record`, `crm_get_record_history`, `crm_score_dedupe`, `crm_get_today_briefing`, `crm_get_pipeline_board`, `crm_get_360_context`, `crm_compile_nl_filter`, `crm_assemble_meeting_brief`.
  - **6 Audited Standard-Write Tools**: `crm_upsert_record`, `crm_composite_write`, `crm_log_activity`, `crm_create_task`, `crm_create_link`, `crm_mint_portal_link`.
  - **3 High-Risk Action-Ledger-Governed Tools**: `crm_issue_quote`, `crm_advance_deal_stage`, `crm_propose_merge` — all fail-closed when Action Ledger is absent or denies, returning `pending_approval` + `approvalUrl` or executing atomically with single-use warrant verification and receipt completion.
- **Closed-Loop Quote & Stage Decision API (`apps/api`, `packages/db`)**: Added `POST /v1/quotes/:quoteId/decide` (`approve` proposing to live Action Ledger + sending via Lane 2 Resend/SES with receipt, or `decline` marking quote `superseded` with structured `DeclineReasonCode` and audit trail) and `POST /v1/deals/:dealId/request-stage-approval`.
- **Live `/today` Decision Execution (`apps/app`)**: Wired `<DecisionCard />` in `TodayWorkspace.tsx` directly to `/api/crm/quotes/:quoteId/decide` with inline Action Ledger approval links, warrant status badges, and sent-receipt feedback.

### Real-Time Org-Scoped SSE & 3-Second Inline Stage-Gate Remediation
- **Tenant-Isolated SSE Live Stream (`apps/api`, `apps/app`)**: Added org-scoped pubsub fan-out in `ConnectionsEventEmitter` and `GET /v1/events/stream` strictly bound to verified `actor.orgId` (zero cross-tenant leakage, 20s keep-alive heartbeats, zero open Postgres connections, clean disconnect unsubscribe), streamed unbuffered through Next.js BFF `/api/crm/events/stream`, and consumed by `TodayWorkspace` and `PipelineBoard` via `useCrmStream`.
- **3-Second Inline Stage-Gate Remediation & 1-Click Approval (`apps/app`)**: Upgraded `PipelineBoard.tsx` so `422 STAGE_GATE_VIOLATION` renders an inline typed remediation form for missing exit-criteria fields (`close_date`, `amount_cents`, `probability_bps`, or custom fields) that atomically saves & advances in one click, and `403 APPROVAL_REQUIRED` offers a 1-click **Request Action Ledger approval** button with inline approval URL.

## [0.1.3] - 2026-12-22

### Design & UX Polish (Archway New v3 Paper Specs)
- **App Shell & Command Bar (`CrmAppFrame.tsx`, `CommandBar.tsx`)**: Added ↑↓ keyboard focus traversal, section headers (`Natural language filter · crm-kernel AST` and `Jump to surface`), keyboard shortcut footer, and refined Revenue Agent drawer prompt starters.
- **Today (`/today`, `TodayWorkspace.tsx`)**: Dedicated Rotting Deals watch strip (`Nd / Nd SLA` + `Add 24h follow-up`), live Upcoming Bookings section, upgraded zero-decisions `All caught up` card, and fail-closed error banners.
- **Pipeline (`/pipeline`, `PipelineBoard.tsx`)**: Weighted stage totals (`Wt $…`) and rotting SLA thresholds in column headers, structured `422` Stage-Gate Blueprint & `403` Action Ledger callouts with direct recovery links and card highlights, plus empty stage & empty pipeline onboarding states.
- **Record 360 (`/records/[slug]/[id]`, `Record360View.tsx`)**: Upgraded 3-column layout (Properties + 4-segment Warmest Intro decay bar + Buying Committee | Underline tabs with Tasks tab, `metadata_only` email badges, quote PDF & governed Issue actions, `<ReceiptAuditSection />` | Right rail with Archway Estate 360, Pre-Meeting Brief, and Transcript → CRM) plus top `X-Merged-Into` redirect banner.
- **Directory & CSV Import (`DirectoryView.tsx`, `CsvImportDialog.tsx`)**: Estate underline tabs, Folk-style Lists table with custom list columns, loading skeleton rows, pagination summary footer, zero-results `Clear filters` card, and `.csv` file picker + detected column mapping preview.
- **Public Buyer Portals (`apps/portals`)**: Aligned CSS variables to exact Archway New v3 Warm Stone & Ink tokens, sentence-case Quote Room headers with `Geist Mono` totals, and styled Turnstile slot on wholesale application.

### Dual-Mode Standalone & Archway Console OAuth 2.1 Auth + Cloud Deploy Fixes
- **Fail-Closed Console JWT Forwarding (`apps/app`)**: Forwarded verified Archway Console `RS256` `at+jwt` access tokens from `crmServerFetch()` and `/api/crm/[...path]` to `crm-api` for strict per-org Postgres 18 `FORCE RLS` isolation; renders a native `Sign in with Archway Console` gate when Console is configured without an active session while remaining 100% standalone when unconfigured; handles fresh Console orgs cleanly (`404 NO_PIPELINES` → empty live pipeline onboarding).
- **Neon Postgres 18 & DigitalOcean App Platform (`sql/setup-app-role.sql`, `deploy/do-app.yaml`)**: Made `setup-app-role.sql` re-runs idempotent under Neon's non-superuser `neondb_owner` role and added explicit `ingress.rules` + `sh -c` pre-deploy migration wiring in `deploy/do-app.yaml`.

## [0.1.2] - 2026-12-22

### Performance (Benchmark-Proven on Live Postgres 18 `FORCE RLS`)
- **1-RTT PostgreSQL Wire-Protocol Pipelining (`packages/db`)**: Enabled `pg@8.23` `pipeline: true`, default pool `max: 20`, pipelined `BEGIN + set_config` in `withOrgTx()`, and 1-RTT `withOrgReadQuery()` preserving strict transaction-scoped `FORCE ROW LEVEL SECURITY` (`crm_app`).
- **Single-CTE Reads & Bounded TTL Caches (`packages/db`)**: Collapsed `getTodayBriefing` (including `upcomingBookings`), `getShellSummary`, `getMetadata`, `getPipelineBoard`, and `getRecordContext` into single-CTE SQL queries; added bounded per-org TTL caches on schema metadata (`30s`), quotas (`30s`), and org metadata (`15s`) with write-path invalidation.
- **Bulk `UNNEST` Write Paths & Dedupe Indexing (`packages/db`)**: Rewrote `batchUpsert` (**9.33 s → 44.9 ms, 208×**), `createBulkIngestJob`, `executeIncumbentMigration` (**10.43 s → 57.5 ms, 181×**), and `ingestMailboxMessages` (**2.86 s → 65.4 ms, 44×**) using bulk `UNNEST` SQL upserts/inserts and bulk audit append; replaced O(N×M) WASM crossings in `previewCsvDedupe` (**1.48 s → 13.2 ms, 112×**) with O(1) exact-key lookup + inverted token/prefix candidate blocking.
- **API Middleware & Next.js SSR Deduplication (`apps/api`, `apps/app`)**: Replaced O(N) array rate-limit buckets with an O(1) bounded two-window sliding counter, pre-warmed `crm-kernel` WASM at server startup, added lightweight `GET /v1/shell` (**~143 ms → 5.95 ms, 24×**), wrapped SSR fetchers in React `cache()`, and parallelized unfiltered `/directory/[slug]` fetches. Added repeatable live Postgres 18 benchmark harness (`scripts/bench-runtime.mjs`).

### Cloud & Container Deployment Kit
- **Multi-Stage Production Dockerfiles (`deploy/Dockerfile.{api,app,portals}`, `.dockerignore`)**: Added Rust 1.100.1 WASM builder stage + CLI bundling to `Dockerfile.api`, fixed pnpm symlink layout in `Dockerfile.portals` and `.tsbuildinfo` caching in `.dockerignore`, wired `CRM_PORTAL_SIGNING_SECRET`, `CLOUDFLARE_TURNSTILE_SECRET_KEY`, and `PORT` auto-detection in `apps/api/src/server.ts` and `deploy/docker-compose.prod.yml`. All 3 images built and runtime-verified as non-root `node`.
- **Turnkey Vercel + Neon + DigitalOcean App Platform Specs (`apps/app/vercel.json`, `deploy/do-app.yaml`, `deploy/DEPLOY.md`)**: Added monorepo Vercel config for `apps/app`, DigitalOcean App Platform spec (API + Public Portals + `PRE_DEPLOY` Neon Postgres 18 migration job), and Archway Console `OAUTH_APP_RESOURCES` launcher wiring guide.

## [0.1.1] - 2026-12-22

### Fixed & Polished
- **Astro Public Buyer Portals (`apps/portals`)**: Moved portal styles out of Astro-scoped `<style>` into global `src/styles/portal.css` aligned with **Archway New v3** warm-paper & ink tokens; redesigned Buyer Quote Room (`/q/[token]` with subtotal/discount breakdown and zero-overflow mobile receipt view), tactile zero-JS time-slot selector on `/book/[token]`, wholesale application on `/apply/[token]`, and customer-facing portal hub on `/`.
- **Calm 4-Screen Daily Driver UI (`apps/app`, `packages/db`, `packages/cli`)**: Fixed 5-stage horizontal Pipeline layout and deal-card `<select>` clipping, fixed `company` pluralization (`Companies`) in Record 360 and repository fallbacks, moved internal Record IDs to a subtle footer row, switched prose fields from monospace to `Instrument Sans`, replaced `Live Postgres 18` badge with a calm live indicator, added empty-state handling for Agent & Flow awareness, and enriched `archway-crm seed` with open tasks and timeline activities.
- **Archway Flows Schema Parity (`packages/flow-extension`)**: Completed all 9 required `billing_attempt_failed` properties in `crm-renewal-risk-escalation.flow.json` for full parity with `subscriptions.manifest.json`.

## [0.1.0] - 2026-12-22

Initial open-source release covering the core engine, calm agent-first workspace, communications, public buyer portals, durable workers, and Archway Estate integrations.

### Added
- **Deterministic Rust/WASM Kernel (`crates/crm-kernel`, `packages/kernel-wasm`)**: Parameterized Filter AST → Postgres SQL compiler with team/territory visibility scoping, formula & Stage-Gate Blueprint / Validation Rule evaluator, fuzzy dedupe & 30-day decay relationship scorer, RFC 8785 canonical JSON digest, and raw-secret scanner.
- **Postgres 18 `FORCE ROW LEVEL SECURITY` Control & Data Plane (`sql/`, `packages/db`, `apps/api`)**: 33 tenant-isolated tables under fail-closed `FORCE RLS` (`crm_app`, `NOSUPERUSER NOBYPASSRLS`), zero runtime DDL, hybrid typed core + `crm_custom_records` + covering side-index (`crm_fi_point_cover_idx`), Atomic Composite `@refId` writes, External-ID & duplicate-safe Batch Upsert, Merge Redirects (`X-Merged-Into`), unlimited Property History, Versioned Quotes, Action Ledger v2 warrant gating, per-org quotas & rate limits, immutable Audit JSONL export, and `/v1/mcp`.
- **Calm 4-Screen Agent-First Daily Driver UI (`apps/app`, `DESIGN.md`)**: Next.js 16 + React 19 + `@archwayai/ui@0.12.0` featuring `/today` Action & Briefing Inbox (`<DecisionCard />`, `<ImpactPreview />`, `<DeclineReasonPicker />`, `<ExecutiveAwarenessList />`), `/pipeline` Focused Deal Board, `/records/[slug]/[id]` Universal 360 View (with Archway Estate 360 sidebar, Pre-Meeting Brief, and Transcript → CRM composer), `/directory/[slug]` NL-to-Filter-AST removable chips + CSV dedupe preview, `Cmd+K` Command Bar, and Console OIDC PKCE / standalone support.
- **3-Lane / 4-Adapter Communications (`packages/mail`)**: Lane 1 (`GmailWorkspaceAdapter`, `Microsoft365GraphAdapter`, `ImapSmtpAdapter`, `CloudflareBccAdapter`) with `metadata_only` privacy default, daily send caps, and consent blocks; Lane 2 (`Resend` + `Amazon SES`) with cold-outbound hard block and signed `Reply-To`.
- **Astro 5 Public Buyer Portals (`apps/portals`)**: Buyer Quote Room (`/q/[token]` + binary `%PDF-1.4` quote download), Turnstile-capable B2B Wholesale Application (`/apply/[token]`), and Public Meeting Scheduler (`/book/[token]`) backed by HMAC-signed portal tokens.
- **Durable Temporal Workers, AI Intelligence, Waterfalls & Incumbent Importers (`packages/workers`, `packages/cli`, `deploy/`)**: `mailboxSyncWorkflow`, `rottingDealSweepWorkflow`, `repCadenceWorkflow` (automatic stop-on-reply/consent/deal-closed/cap guards), `bulkCsvIngestWorkflow`, Transcript-to-CRM / Pre-Meeting Brief / `ai_magic` agents, point-in-time reconciled integer-cents Pipeline Waterfalls + DuckDB NDJSON snapshot export, one-click **Salesforce / HubSpot / Folk CRM** importers (`POST /v1/import/migrate`, `archway-crm import`), production Dockerfiles, `deploy/docker-compose.prod.yml`, and `backup.sh`.
- **Archway Estate Integrations (`packages/flow-extension`, `packages/semantic-layer`, `agent-pack/`)**: Verified `archway.flow-extension.v1` manifest + 3 starter Flow templates, `crm_revenue` Semantic Layer v3 group + live `/v1/analytics/revenue`, `connections-cdp` cohort adapter, and Commerce/Subscriptions/Helpdesk sync endpoints.
