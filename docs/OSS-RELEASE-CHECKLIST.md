# Archway CRM v2.5.0-rc.1 Open-Source Release Checklist (Prod Preview)

Status: **Prod Preview Ready (Pre-Announcement)**. All engineering, security, clean-room licensing, UI/UX, and live Postgres 18 verification gates below are verified on `main`. Public tagging, GitHub Release publication, and external announcements remain intentionally held pending operator go-ahead.

## Licensing & Clean-Room Hygiene
- [x] `LICENSE` (Apache-2.0) and `NOTICE` present at repository root.
- [x] Zero AGPL, GPL, SSPL, BSL-1.1, or proprietary dependencies (`deny.toml` + `scripts/check-invariants.mjs`).
- [x] Zero `ee/` or `enterprise/` directories.
- [x] Zero raw credentials or tokens persisted in Postgres (`*_ref` and `*_sha256` columns only).
- [x] `agent-pack/archway.manifest.json` hashes verified against `AGENTS.md`, `permissions.json`, `mcp.json`, and `config.json`.

## Security, Multi-Tenancy & Commercial Eligibility Gates
- [x] All 89 tenant tables across `sql/0001_init.sql`..`sql/0022_default_deny_agent_principals.sql` enforce `ENABLE` + `FORCE ROW LEVEL SECURITY` scoped to `current_setting('app.org_id', true)`.
- [x] Runtime enforces least-privilege `crm_app` (`NOSUPERUSER NOBYPASSRLS`) and refuses superuser/BYPASSRLS roles on startup.
- [x] Agent principals default to deny (exact-name `allowed_tools` allowlists; writes routed through `/v1/mcp`; `403 AGENT_SCOPED_TO_MCP` on REST writes).
- [x] Every user/LLM filter compiles exclusively through `crm-kernel` WASM (`0` raw SQL interpolation).
- [x] Public portal (`/q/[token]`, `/apply/[token]`, `/book/[token]`, `/estimate/[token]`) & BCC endpoints verify HMAC signatures (`timingSafeEqual`) before opening tenant-scoped DB transactions.
- [x] All high-risk agent actions (9 of 94 MCP tools) require Action Ledger v2 single-use warrants.
- [x] Execution-time commercial eligibility suppresses existing customers (`lifecycle_stage = 'customer'`, active ARR, or won deals) and contacts with unresolved `HIGH`/`URGENT` Helpdesk escalations at both enrollment and step advance.
- [x] Fail-closed `CRM_SHADOW_MODE=1` soak fence and `CRM_DISABLE_AUTOMATED_OUTBOUND=1` kill switch verified.
- [x] `POST /v1/gtm/capture` enforces deterministic `Idempotency-Key` / `submission_id` deduplication, consumer-domain hygiene, and non-blocking webhook status reporting.

## Automated Verification & UX Gates
- [x] `pnpm run verify` (build, typecheck, `scripts/check-invariants.mjs`, `scripts/verify-estate-contracts.mjs`).
- [x] OpenAPI 3.1 contract verified at 213 paths under the `< 15,000` gzipped byte cap.
- [x] Exact 94 MCP tools verified by `packages/mcp` tests.
- [x] Zero native `<select>`, `--ds-border`, or `crm-btn-secondary` in `apps/app/src/components/*.tsx`.
- [x] Python SDK (`packages/sdk-python`) unittest suite green across core, v2.4, v2.5 multi-pipeline, and GTM Command Center routes.
- [x] Headless Chromium UI E2E + 32/32 responsive checks (`390x844` mobile and `768x1024` tablet) with `0px` horizontal overflow and `0` console errors.
- [x] Live Postgres 18 `FORCE RLS` CI E2E (`phase0`..`phase3`, `wave23`, `5a`..`5k` including capture idempotency and execution-time eligibility).
- [x] Production preview verified live across `https://crm.archwayai.com`, `https://api.crm.archwayai.com`, and `https://portals.crm.archwayai.com`.

## Public Release & Announcement Gate (Held Pending Operator Approval)
- [ ] Complete `GTM-05` internal dogfooding soak on live workspace with outbound interlock reviewed.
- [ ] Cut annotated release tag: `git tag -a v2.5.0 -m "Archway CRM v2.5.0"`
- [ ] Push tag and publish GitHub Release from `CHANGELOG.md`.
- [ ] Publish public OSS release announcement and documentation links.
