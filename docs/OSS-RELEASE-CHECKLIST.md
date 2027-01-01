# Archway CRM open-source release checklist

Status is ready for public release tagging (`v2.7.0`). All engineering, security, licensing, UI, and live PostgreSQL 18 verification gates below pass on `main`. Public tagging, GitHub Release publication, and external announcements remain held pending operator approval.

## Licensing and clean-room hygiene

- [x] `LICENSE` (Apache-2.0) and `NOTICE` are present at repository root.
- [x] Zero AGPL, GPL, SSPL, BSL-1.1, or proprietary dependencies (`deny.toml` and `scripts/check-invariants.mjs`).
- [x] Zero `ee/` or `enterprise/` directories.
- [x] Zero raw credentials or tokens persisted in PostgreSQL (`*_ref`, `*_hash`, and `*_sha256` columns only).
- [x] `agent-pack/archway.manifest.json` hashes match `AGENTS.md`, `permissions.json`, `mcp.json`, and `config.json`.

## Security, multi-tenancy, and commercial eligibility gates

- [x] All 93 tenant tables across `sql/0001_init.sql` through `sql/0029_standalone_auth_and_warrants.sql` enforce `ENABLE` and `FORCE ROW LEVEL SECURITY` scoped to `(SELECT public.archway_org_id())`, with migrations `0001` through `0028` pinned in `sql/frozen-migrations.json`.
- [x] Runtime enforces least-privilege `crm_app` (`NOSUPERUSER NOBYPASSRLS`) and refuses superuser or `BYPASSRLS` roles on startup.
- [x] Standalone email and password authentication (`crm_local_users`) uses scrypt password hashes and AES-256-GCM encrypted `HttpOnly` session cookies (`ARCHWAY_CRM_SESSION_SECRET`), and first-run setup locks after the initial admin account is created (`409 ALREADY_INITIALIZED`).
- [x] Agent principals default to deny (exact-name `allowed_tools` allowlists, writes routed through `/v1/mcp`, `403 AGENT_SCOPED_TO_MCP` on REST writes).
- [x] Every user and model filter compiles through `crates/crm-kernel` WASM with zero raw SQL interpolation.
- [x] Public portal (`/q/[token]`, `/apply/[token]`, `/book/[token]`, `/estimate/[token]`) and BCC endpoints verify HMAC signatures with `timingSafeEqual` before opening tenant-scoped database transactions.
- [x] All high-risk actions (9 of 94 MCP tools) require single-use, target-bound approval warrants via `PostgresLocalActionLedger` (`crm_local_warrants`, `war_local_v1.*`) in standalone mode or Archway Action Ledger (`war_v1`).
- [x] Execution-time commercial eligibility suppresses existing customers (`lifecycle_stage = 'customer'`, active ARR, or won deals) and contacts with unresolved `HIGH` or `URGENT` Helpdesk escalations at both enrollment and step advance.
- [x] Fail-closed `CRM_SHADOW_MODE=1` soak fence and `CRM_DISABLE_AUTOMATED_OUTBOUND=1` kill switch verified.
- [x] `POST /v1/gtm/capture` enforces deterministic `Idempotency-Key` and `submission_id` deduplication, consumer-domain hygiene, and non-blocking webhook status reporting.

## Automated verification and UX gates

- [x] `pnpm run verify` (build, typecheck, `scripts/check-invariants.mjs`, `scripts/verify-estate-contracts.mjs`).
- [x] OpenAPI 3.1 contract verified at 216 paths and 271 operations at 14,480 gzipped bytes (under the 15,000-byte cap).
- [x] Exact 94 MCP tools verified live over `/v1/mcp` and by `packages/mcp` tests.
- [x] Zero native `<select>`, `--ds-border`, or `crm-btn-secondary` in `apps/app/src/components/*.tsx`.
- [x] Python SDK (`packages/sdk-python`) unittest suite green across core, v2.4, v2.5 multi-pipeline, and GTM Command Center routes.
- [x] Live single-host Docker Compose stack (`./deploy/single-host/up.sh --seed`) verified end to end across all 5 healthy containers (`postgres`, `crm-api`, `crm-worker`, `crm-app`, `crm-portals`), standalone auth setup, local `war_local_v1.*` deal close, quote issue and `%PDF-1.4` rendering, public buyer portals with `frame-ancestors` CSP, `scripts/smoke-standalone.mjs`, `/v1/mcp`, and 4 Retina workspace screenshots (`docs/assets/crm-*.png`) with zero console errors and zero horizontal overflow.
- [x] Multi-arch GHCR container publish workflow (`.github/workflows/release-images.yml`) configured for `linux/amd64` and `linux/arm64` with SHA-pinned GitHub Actions.
- [x] Live PostgreSQL 18.7 `FORCE RLS` (93 tables) and Rust/WASM `crm-kernel` benchmarks measured across 5 isolated runs and published in `docs/BENCHMARKS.md` with copy-paste reproduction commands.
- [x] Zero-dependency 1-command Chrome Extension release ZIP packager (`pnpm --filter @archwayai/crm-extension package` writing `apps/extension/dist/archway-crm-clipper-v2.7.0.zip`) verified by behavioral PKZIP, inflate, and CRC-32 tests (plus `unzip -t` CLI verification).
- [x] Workspace package versions, `Cargo.toml`, `Cargo.lock`, `packages/sdk-python`, `apps/extension/manifest.json`, `agent-pack/archway.manifest.json`, and `CHANGELOG.md` (`v2.6.0`, `v2.6.1`, `v2.7.0`) aligned to `2.7.0`.
- [x] Live PostgreSQL 18 `FORCE RLS` CI E2E (`phase0` through `phase3`, `wave23`, `5a` through `5k`).

## Public release and announcement gate (held pending operator approval)

- [ ] Complete final operator review of `README.md`, `docs/MIGRATING.md`, `docs/BENCHMARKS.md`, `docs/LAUNCH-KIT.md`, and `CHANGELOG.md`.
- [ ] Cut annotated release tag with `git tag -a v2.7.0 -m "Archway CRM v2.7.0"`.
- [ ] Push `v2.7.0` tag to publish multi-arch GHCR images and create the GitHub Release from `CHANGELOG.md`.
- [ ] Publish Show HN, Product Hunt, and public documentation links.
