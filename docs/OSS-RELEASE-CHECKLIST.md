# Archway CRM open-source release checklist

Release candidate status for `v2.7.0` is **Wave 1 through Wave 3 OSS launch-readiness hardening merged on `main` (PRs `#62` through `#80`), held pending final operator pre-announcement gates**. All core database, API, CSV import/export, mailbox fail-closed, buyer-effect outbox, idempotency, OpenAPI 3.1 (`366/366` live `/v1` operations), Delivery & Operations Health recovery UI, two-step Apollo prospecting UI, automatic WASM build, and standalone Slack documentation work has landed. Public release tagging, GitHub Release publication, and external launch posts remain held until the operator pre-announcement gates below are completed and approved.

## Licensing and clean-room hygiene

- [x] `LICENSE` (Apache-2.0) and `NOTICE` are present at repository root.
- [x] Zero AGPL, GPL, SSPL, BSL-1.1, or proprietary dependencies (`deny.toml` and `scripts/check-invariants.mjs`).
- [x] Zero `ee/` or `enterprise/` directories.
- [x] Zero raw credentials or tokens persisted in PostgreSQL (`*_ref`, `*_hash`, and `*_sha256` columns only).
- [x] Zero local workstation paths in tracked files (`[no-local-paths]` in `scripts/check-invariants.mjs`).
- [x] `agent-pack/archway.manifest.json` hashes match `AGENTS.md`, `permissions.json`, `mcp.json`, and `config.json`.

## Security, multi-tenancy, and operational reliability gates

- [x] All `95` tenant tables across `32` SQL migrations (`sql/0001_init.sql` through `sql/0032_buyer_effect_outbox.sql`) enforce `ENABLE` and `FORCE ROW LEVEL SECURITY` scoped to `(SELECT public.archway_org_id())`, with migrations `0001` through `0028` pinned in `sql/frozen-migrations.json` and the 32-file manifest digest `e67e9e0e5291e2df9f7c122384b9388d125a525f2b2c3d58304c5341b8a98173` checked in `deploy/DEPLOY.md`.
- [x] Runtime enforces least-privilege `crm_app` (`NOSUPERUSER NOBYPASSRLS`) and refuses superuser or `BYPASSRLS` roles on startup.
- [x] Logical restore verification script (`deploy/single-host/verify-restore.sql`) and offline disposable-cluster regression test (`scripts/test-restore-check.sh`) cover all `95` tables and `crm_buyer_effect_due_orgs` through migration `0032`.
- [x] Standalone email and password authentication (`crm_local_users`) uses scrypt password hashes and AES-256-GCM encrypted `HttpOnly` session cookies (`ARCHWAY_CRM_SESSION_SECRET`), and first-run setup locks after initial admin creation (`409 ALREADY_INITIALIZED`).
- [x] Agent principals default to deny (exact-name `allowed_tools` allowlists, writes routed through `/v1/mcp`, `403 AGENT_SCOPED_TO_MCP` on REST writes).
- [x] Record-view filters and custom-object keyset pagination compile through `crates/crm-kernel` WASM to parameterized SQL with canonical `NULLS LAST` cursors; `pnpm run build` compiles `crm_kernel.wasm` automatically via `--if-missing` (PR `#75`).
- [x] `94` MCP tools in `@archwayai/crm-mcp`, including `9` warrant-annotated high-risk tools gated conditionally behind single-use, target-bound approval warrants via `PostgresLocalActionLedger` (`crm_local_warrants`, `war_local_v1.*`, `/governance?warrant=<actionId>`) or Action Ledger (`war_v1`), with `shadow` and `sandbox` simulation parity (`simulated: true`, PRs `#66`, `#78`).
- [x] Disconnected Gmail, Microsoft 365, and IMAP mailboxes fail closed with `503 MAILBOX_CREDENTIALS_UNAVAILABLE`, unified sync health gates M365 `@odata.nextLink` continuation pages and Gmail paginated reply-first history recovery, and `crm_cadence_dispatch_claims` prevent duplicate sends (PRs `#62`, `#76`).
- [x] Transactional `crm_buyer_effect_outbox` with `lease_id` fencing and an automatic `crm-api` recovery loop (`crm_buyer_effect_due_orgs`) protects quote-acceptance emails and booking calendar writes across transient provider outages, paired with locked quote expiration and currency checks and duration-aware booking availability plus `btree_gist` exclusion constraints (PRs `#68`, `#78`).
- [x] Solo-founder **Delivery & Operations Health** screen on `/governance` (`GET /v1/ops/delivery-health` + 1-click **Confirm sent**, **Release & retry**, and **Retry now** recovery without raw SQL, PR `#80`).
- [x] Unified CSV normalization across `6` sources (`generic`, `hubspot`, `salesforce`, `folk`, `attio`, `apollo` with `18` bundled sample CSVs), authoritative external IDs with explicit `identity_conflict` reporting, server-backed `dry_run: true` preview before apply, sticky `withdrawn` consent across batch and single upserts, and documented primary-first caveat for multi-value Attio domains/emails (PRs `#65`, `#69`, `#73`, `#77`).
- [x] Bounded filtered CSV export (`POST /v1/objects/:slug/export.csv`, up to `50,000` rows or `25 MiB` per request) with RBAC row scoping, field masking, spreadsheet formula neutralization, and exact completeness response headers (`X-Export-Row-Count`, `X-Export-Truncated`, `X-Export-Limit-Rows`, `X-Export-Limit-Bytes`, PRs `#69`, `#80`).
- [x] Dedicated two-step BYO Apollo prospecting UI (`ApolloProspectModal`, **Find prospects (Apollo)**) and REST API (zero-credit search, redacted persistence, and explicit credit confirmation before enrich, PRs `#64`, `#75`).
- [x] Durable PostgreSQL REST idempotency receipts (`crm_rest_idempotency_keys`, 15-minute TTL, `512 KiB` bounded streaming capture with `x-idempotency-body-omitted: true` compact receipts, 20-second lease heartbeats, zero double-execution on receipt write failure, `409 IDEMPOTENCY_KEY_REUSED`, PRs `#72`, `#79`).
- [x] OpenAPI 3.1 contract verified at `309` paths and `372` total operations (`366/366` live `/v1` operations, `100%` route coverage verified automatically against live Hono `app.routes` in `apps/api/test/rest-idempotency-and-openapi-live-pg.test.mjs`, `37,523` bytes gzipped locally, PRs `#72`, `#79`, `#80`).
- [x] Standalone Slack App setup and fail-closed production signature verification (`CRM_SLACK_BOT_TOKEN`, `CRM_SLACK_SIGNING_SECRET`, `CRM_SLACK_WEBHOOK_URL` forwarded in `deploy/docker-compose.prod.yml`; `503 SLACK_SIGNING_SECRET_NOT_CONFIGURED` and `401 SLACK_SECRET_UNRESOLVED` enforced in production; complete operator recipe in `docs/SLACK-SETUP.md`, PR `#79` and docs pass).

## Live PostgreSQL 18, loopback HTTP, and headless Chromium verification

These suites exercise real PostgreSQL 18 (`95` `FORCE RLS` tables, least-privilege `NOSUPERUSER NOBYPASSRLS`), real loopback HTTP TCP (`@hono/node-server` + `fetch()`), and real headless Chromium with zero preview fallback. External third-party provider endpoints (Gmail, Microsoft 365, Apollo, Slack, Resend/SES) run through deterministic local adapters in CI; real external-account tests stay under Operator Pre-Announcement Gates below.

- [x] **Journeys 01 through 12 (`pnpm run verify:founder`, PRs `#62` through `#73`):** empty workspace install (`CRM_SEED_DEMO_RECORDS=0`), HubSpot migration (`$5M` prospect `arr_cents=null`, `withdrawn` consent, EU currency, `$80k` weighted forecast), non-destructive partial re-import, two-step Apollo prospecting, `/v1/clipper/upsert`, Gmail 503 history pagination and degraded-health cadence gating, opt-out suppression vs prospect eligibility, quote delivery/buyer room/`%PDF-1.4`/acceptance, concurrent idempotent acceptance and `[201, 409]` booking protection, standalone `/governance?warrant=` approval and single-use replay rejection, 205-record custom-object `NULLS LAST` pagination, and bounded filtered CSV export plus cross-restart PostgreSQL idempotency replay.
- [x] **Journeys 13 through 27 (`pnpm run verify:founder` 27-journey suite + live PG18 suites in PRs `#75` through `#80`):** all `18` bundled sample CSVs across `6` sources, changed external domains/emails reconciliation and `identity_conflict` handling, omitted-field preservation on partial updates, unified generic and incumbent consent parity, disconnected mailbox fail-closed `503 MAILBOX_CREDENTIALS_UNAVAILABLE`, M365 `@odata.nextLink` continuation deferral, Gmail reply-first recovery before outbound advancement, quote acceptance survival across mail failure via `crm_buyer_effect_outbox`, booking survival across mail and calendar failure, locked quote expiration and currency updates, shadow/sandbox `simulated: true` parity, oversized (`> 512 KiB`) and interrupted idempotent writes with lease heartbeats, exported CSV workspace reconciliation with completeness headers, logical backup/restore preservation (`verify-restore.sql`), and browser-based agent approval against live `crm-api`.
- [x] **Production-backed headless Chromium E2E (`pnpm run verify:ui:prod`):** exercises the Next.js operator app and Astro portals against live `crm-api` and PostgreSQL 18 with zero preview fallback.

## Automated checks and benchmarks

- [x] `pnpm run build`, `pnpm run typecheck`, `pnpm run check` (`scripts/check-invariants.mjs`), `pnpm run check:test`, and AST regression checks (`test:source-grep-ratchet`, `test:db-loop-ratchet`, `test:canonical-helpers-ratchet`).
- [x] Exact `94` MCP tools (`9` warrant-annotated) verified over `/v1/mcp` and by `packages/mcp` tests.
- [x] Python SDK (`packages/sdk-python`) unittest suite green across core, v2.4, v2.5 multi-pipeline, and GTM Command Center routes.
- [x] Multi-arch GHCR container publish workflow (`.github/workflows/release-images.yml`) configured for `linux/amd64` and `linux/arm64` with SHA-pinned GitHub Actions.
- [x] 5-trial loopback HTTP and PostgreSQL 18.7 `FORCE RLS` benchmarks at `500`-company and `5,000`-company scales published in `docs/BENCHMARKS.md` with honest `client_query_batches` naming, topology disclosure, and planned `50,000`-company / `250,000`-contact / `1,000,000`-activity post-release scale benchmark scope.
- [x] Zero-dependency 1-command Chrome Extension release ZIP packager (`pnpm --filter @archwayai/crm-extension package` writing `apps/extension/dist/archway-crm-clipper-v2.7.0.zip`) verified by PKZIP, inflate, and CRC-32 tests.
- [x] Workspace package versions, `Cargo.toml`, `Cargo.lock`, `packages/sdk-python`, `apps/extension/manifest.json`, `agent-pack/archway.manifest.json`, and `CHANGELOG.md` aligned to `2.7.0`.

## Operator pre-announcement gates (held pending operator approval)

Complete these live-environment and live-credential checks with real operator accounts before tagging `v2.7.0` or announcing publicly:

- [ ] **Live Gmail OAuth check:** connect a real Gmail test account, verify inbound history sync, reply detection, and outbound send/disconnect behavior end to end.
- [ ] **Live Microsoft 365 OAuth check:** connect a real M365 test mailbox, verify delta sync, continuation paging, and outbound send end to end.
- [ ] **Live Apollo API check:** configure a real `CRM_ENRICH_APOLLO_KEY`, run zero-credit prospect search and explicit credit-confirmed enrichment through `ApolloProspectModal`, and reconcile actual credit usage.
- [ ] **Live Slack App check:** follow `docs/SLACK-SETUP.md` against a development Slack workspace, verify live Block Kit delivery (`status: "sent"`), confirm unsigned callback rejection (`401 INVALID_SLACK_SIGNATURE`), and click **Approve** on a live interactive approval card.
- [ ] **Live transactional mail check:** send a real quote proposal and buyer acceptance confirmation through Resend or AWS SES and verify headers, signed buyer-room links, and bounce/unsubscribe handling.
- [ ] **Clean multi-arch Docker install and logical restore dry run:** run empty-workspace `./deploy/single-host/up.sh` on both `linux/amd64` and `linux/arm64`, complete a live `deploy/single-host/backup.sh` and logical restore verified with `deploy/single-host/verify-restore.sql` (`CRM_RESTORE_READY`) and the 32-file migration digest on `0001` through `0032`, and test multi-instance worker concurrency.
- [ ] **Final operator review and release publication:** review `README.md`, `docs/MIGRATING.md`, `docs/SLACK-SETUP.md`, `docs/BENCHMARKS.md`, `docs/LAUNCH-KIT.md`, `deploy/DEPLOY.md`, and `CHANGELOG.md`, cut `git tag -a v2.7.0 -m "Archway CRM v2.7.0"`, push tag to publish multi-arch GHCR images, create the GitHub Release, and publish Show HN and X (hold Product Hunt until live-provider first-10-minutes walkthrough completes).
