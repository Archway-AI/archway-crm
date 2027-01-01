# Archway CRM open-source release checklist

Release candidate status for `v2.7.0` is **verified on the 12-journey founder acceptance suite, held pending final pre-tag operator gates**. All 12 day-one founder journeys pass against live PostgreSQL 18.7 (`scripts/verify-founder-journey.mjs`, gated in CI) and the Astra 6.3 P0 data-integrity, Gmail sync, Apollo prospecting, standalone warrant inbox, quote delivery, atomic booking, Attio and Apollo UI import presets, server-side filtered CSV export, custom-object pagination, durable PostgreSQL REST idempotency, OpenAPI 3.1 schema completion, and release parity fixes have landed (PRs `#62` through `#73`). Public release tagging, GitHub Release publication, and external launch posts remain held until the remaining unchecked gates below are completed and approved by the operator.

## Licensing and clean-room hygiene

- [x] `LICENSE` (Apache-2.0) and `NOTICE` are present at repository root.
- [x] Zero AGPL, GPL, SSPL, BSL-1.1, or proprietary dependencies (`deny.toml` and `scripts/check-invariants.mjs`).
- [x] Zero `ee/` or `enterprise/` directories.
- [x] Zero raw credentials or tokens persisted in PostgreSQL (`*_ref`, `*_hash`, and `*_sha256` columns only).
- [x] `agent-pack/archway.manifest.json` hashes match `AGENTS.md`, `permissions.json`, `mcp.json`, and `config.json`.

## Security, multi-tenancy, and commercial eligibility gates

- [x] All 94 tenant tables across `sql/0001_init.sql` through `sql/0031_rest_idempotency_receipts.sql` enforce `ENABLE` and `FORCE ROW LEVEL SECURITY` scoped to `(SELECT public.archway_org_id())`, with migrations `0001` through `0028` pinned in `sql/frozen-migrations.json`.
- [x] Runtime enforces least-privilege `crm_app` (`NOSUPERUSER NOBYPASSRLS`) and refuses superuser or `BYPASSRLS` roles on startup.
- [x] Standalone email and password authentication (`crm_local_users`) uses scrypt password hashes and AES-256-GCM encrypted `HttpOnly` session cookies (`ARCHWAY_CRM_SESSION_SECRET`), and first-run setup locks after the initial admin account is created (`409 ALREADY_INITIALIZED`).
- [x] Agent principals default to deny (exact-name `allowed_tools` allowlists, writes routed through `/v1/mcp`, `403 AGENT_SCOPED_TO_MCP` on REST writes).
- [x] Record-view filters and custom-object keyset pagination compile through `crates/crm-kernel` WASM to parameterized SQL with canonical `NULLS LAST` cursors; application repositories execute parameterized queries directly under `FORCE RLS`.
- [x] Public portal (`/q/[token]`, `/apply/[token]`, `/book/[token]`, `/estimate/[token]`) and BCC endpoints verify HMAC signatures with `timingSafeEqual` before opening tenant-scoped database transactions.
- [x] All high-risk actions (9 of 94 MCP tools) require single-use, target-bound approval warrants via `PostgresLocalActionLedger` (`crm_local_warrants`, `war_local_v1.*`) in standalone mode (reviewed in `/governance?warrant=<actionId>`) or Archway Action Ledger (`war_v1`).
- [x] Execution-time commercial eligibility distinguishes active customer `arr_cents` from prospect `Annual Revenue`, enforces imported opt-outs (`consent_state = 'withdrawn'`), and suppresses existing customers and contacts with unresolved `HIGH` or `URGENT` Helpdesk escalations at both enrollment and step advance.
- [x] Fail-closed `CRM_SHADOW_MODE=1` soak fence and `CRM_DISABLE_AUTOMATED_OUTBOUND=1` kill switch verified.
- [x] `POST /v1/gtm/capture` enforces deterministic `Idempotency-Key` and `submission_id` deduplication, consumer-domain hygiene, and non-blocking webhook status reporting.

## Production-backed founder-journey acceptance suite (`scripts/verify-founder-journey.mjs`)

Verified `12/12 PASS` on 2027-01-01 against live PostgreSQL `18.7 (Homebrew)` (94 `FORCE RLS` tables across migrations `0001` through `0031`, least-privilege `NOSUPERUSER NOBYPASSRLS` role, real loopback HTTP TCP via `@hono/node-server` + `fetch()`, zero sample mode, deterministic local mail, Apollo, and Gmail adapters, wired into CI via `.github/workflows/ci.yml`):

- [x] **01. Fresh empty workspace install** (PR `#63`): `bootstrapWorkspace` (`CRM_SEED_DEMO_RECORDS=0`) creates the active `sales` pipeline (6 stages), returns HTTP 200 with 0 deals on `GET /v1/pipelines/board`, and leaves `crm_companies`, `crm_people`, and `crm_deals` at `0`.
- [x] **02. Realistic CRM migration** (PR `#65`): HubSpot CSV preserves `$5,000,000` prospect `Annual Revenue` with `arr_cents = null`, marks opted-out contact `consent_state = 'withdrawn'`, parses European `"1.234,56" EUR` as `123456` cents, and forecasts `$100,000` USD Negotiation deal at `8000` bps (`$80,000` weighted forecast via `GET /v1/forecast`).
- [x] **03. Non-destructive partial re-import** (PR `#65`): partial CSV (`Record ID,Deal Name`) updates title to `Renewal` while preserving `stage_slug = 'negotiation'`, `amount_cents = 123456`, `currency = 'EUR'`, and `status = 'open'`.
- [x] **04. Two-step Apollo prospecting** (PR `#64`): redacted `/mixed_people/api_search` persists prospect by `apollo_id`; unconfirmed `/v1/enrichment/apollo/enrich` returns `confirmation_required: true` with `0` Apollo HTTP calls; confirmed enrich calls `/people/match` and merges verified email.
- [x] **05. Browser capture**: `POST /v1/clipper/upsert` creates and deduplicates contacts cleanly on repeat capture.
- [x] **06. Gmail sync resilience via HTTP and PG18** (PR `#62`): real Gmail mailbox created via `POST /v1/mailboxes` and synced via HTTP `POST /v1/mailboxes/:id/sync`; HTTP 503 on message 1 with `nextPageToken: 'p2'` holds persisted `crm_mailboxes.cursor_json.historyId = '100'` (`syncHealth = 'degraded'`), preserves `pendingMessageIds` and `historyPageToken`, and causes `POST /v1/cadences/:id/advance` (`advanceRepCadenceStep`) to return `deferred_mailbox_unhealthy` (`0` outbound sends); retry ingests recovered messages into `crm_mailbox_sync_events`, clears `syncHealth` to `'healthy'`, and advances `historyId` only after draining pending messages and live catch-up.
- [x] **07. Sequence suppression and prospect eligibility** (PR `#65`): cadence advance stops imported opted-out contact (`stopped_consent`, `0` sends) while dispatching cleanly for the `$5M` prospect (`1` send).
- [x] **08. Quote issuance, buyer room, PDF, and acceptance** (PR `#68`): non-sandbox quote send delivers email with signed buyer-room and PDF links; `GET /v1/public/quotes/:token` strips internal delivery and ledger fields; PDF returns valid `%PDF-1.` bytes; acceptance marks quote `accepted` and transitions deal to won.
- [x] **09. Idempotent acceptance and concurrent booking protection** (PR `#68`): 2 concurrent plus 1 repeat quote accepts emit exactly 1 `crm_deal_won` event with immutable `signed_at`; 2 concurrent booking requests for the same slot return `[201, 409]` (`BOOKING_SLOT_UNAVAILABLE`).
- [x] **10. Standalone agent warrant approval end to end** (PR `#66`): standalone admin setup and sign-in, MCP `crm_advance_deal_stage` returns `/governance?warrant=act_local_...`, admin inspects and approves `war_local_v1`, agent redeems warrant, deal moves to `closed_won`, warrant flips to `consumed`, and replaying the consumed `war_local_v1` token fails closed with `403 INVALID_WARRANT` on REST and `INVALID_WARRANT` on MCP.
- [x] **11. Custom-object 205-record pagination** (PR `#70`): 205 `subscription` records with ties and NULLs paginate across `[50, 50, 50, 50, 5]` pages with 205 unique IDs, `0` duplicates, `0` skips, strictly non-increasing `mrr_cents` across rows `0..149`, and `NULLS LAST` ordering across rows `150..204`.
- [x] **12. Full filtered CSV export and cross-restart durable PostgreSQL idempotency** (PRs `#69` and `#72`): `POST /v1/objects/company/export.csv` returns `text/csv`, `X-Export-Truncated: false`, exact company count, and neutralizes `=HYPERLINK(...)` formula injection with `'=`; two independent `createCrmApp` instances sharing the same PostgreSQL 18 pool prove `Idempotency-Key` replay (`x-idempotent-replayed: true`, identical record ID, 0 duplicates) and payload-mismatch rejection (`409 IDEMPOTENCY_KEY_REUSED`).

## Automated verification and benchmark gates

- [x] `pnpm run build`, `pnpm run typecheck`, `pnpm run check` (`scripts/check-invariants.mjs`), and AST regression checks (`test:source-grep-ratchet`, `test:db-loop-ratchet`, `test:canonical-helpers-ratchet`).
- [x] `pnpm run verify:founder` (12/12 live PostgreSQL 18 journeys) wired into `.github/workflows/ci.yml` (`workspace` job) and `scripts/smoke-standalone.mjs` strengthened to verify `/v1/pipelines/board`, `/v1/warrants/pending`, `/governance?warrant=act_local_smoke_check` SSR, and `/v1/objects/company/export.csv`.
- [x] OpenAPI 3.1 contract verified at 228 paths and 284 operations at 14,322 gzipped bytes (under the 15,000-byte cap).
- [x] Exact 94 MCP tools verified over `/v1/mcp` and by `packages/mcp` tests.
- [x] Zero native `<select>`, `--ds-border`, or `crm-btn-secondary` in `apps/app/src/components/*.tsx`.
- [x] Python SDK (`packages/sdk-python`) unittest suite green across core, v2.4, v2.5 multi-pipeline, and GTM Command Center routes.
- [x] Multi-arch GHCR container publish workflow (`.github/workflows/release-images.yml`) configured for `linux/amd64` and `linux/arm64` with SHA-pinned GitHub Actions.
- [x] End-to-end loopback HTTP and PostgreSQL 18.7 `FORCE RLS` benchmarks at 500-company and 5,000-company scales (plus 205 custom records and 8-way concurrency) measured across 5 isolated trials and published in `docs/BENCHMARKS.md` with honest `client_query_batches` naming and topology disclosure.
- [x] Zero-dependency 1-command Chrome Extension release ZIP packager (`pnpm --filter @archwayai/crm-extension package` writing `apps/extension/dist/archway-crm-clipper-v2.7.0.zip`) verified by behavioral PKZIP, inflate, and CRC-32 tests.
- [x] Workspace package versions, `Cargo.toml`, `Cargo.lock`, `packages/sdk-python`, `apps/extension/manifest.json`, `agent-pack/archway.manifest.json`, and `CHANGELOG.md` aligned to `2.7.0`.

## Remaining pre-tag and public announcement gates (held pending operator approval)

- [ ] Run a production-backed browser Playwright walkthrough against a live single-host Docker Compose stack (`./deploy/single-host/up.sh` with zero sample mode) covering `/sign-in`, `/pipeline`, `/governance?warrant=...`, and Buyer Deal Room acceptance.
- [ ] Run a logical backup and restore verification (`deploy/single-host/verify-restore.sql` and `scripts/test-restore-check.sh`) on the final `0001` through `0031` release candidate schema.
- [ ] Run authorized live-provider credential smoke checks (Apollo API, Gmail OAuth mailbox sync, Resend or SES delivery) outside mock adapters before recommending production CRM replacement.
- [ ] Complete final operator review of `README.md`, `docs/MIGRATING.md`, `docs/BENCHMARKS.md`, `docs/LAUNCH-KIT.md`, and `CHANGELOG.md`.
- [ ] Cut annotated release tag with `git tag -a v2.7.0 -m "Archway CRM v2.7.0"`, push tag to publish multi-arch GHCR images, create the GitHub Release, and publish Show HN and Product Hunt.
