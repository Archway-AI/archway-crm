# Archway CRM v0.1.0 Open-Source Release Checklist

## Licensing & Clean-Room Hygiene
- [x] `LICENSE` (Apache-2.0) and `NOTICE` present at repository root.
- [x] Zero AGPL, GPL, SSPL, BSL-1.1, or proprietary dependencies (`deny.toml` + `scripts/check-invariants.mjs`).
- [x] Zero `ee/` or `enterprise/` directories.
- [x] Zero raw credentials or tokens persisted in Postgres (`*_ref` and `*_sha256` columns only).

## Security & Multi-Tenancy Gates
- [x] All 33 tenant tables in `sql/0001_init.sql`..`sql/0004_phase4_scale_snapshots.sql` enforce `ENABLE` + `FORCE ROW LEVEL SECURITY` scoped to `current_setting('app.org_id', true)`.
- [x] Runtime enforces least-privilege `crm_app` (`NOSUPERUSER NOBYPASSRLS`) and refuses superuser/BYPASSRLS roles on startup.
- [x] Every user/LLM filter compiles exclusively through `crm-kernel` WASM (`0` raw SQL interpolation).
- [x] Public portal & BCC endpoints verify HMAC signatures (`timingSafeEqual`) before opening tenant-scoped DB transactions.
- [x] All high-risk agent actions require Action Ledger v2 single-use warrants.

## Automated Verification Gates
- [x] `pnpm run build && pnpm run typecheck` (all 13 workspace projects).
- [x] `pnpm run check` (`scripts/check-invariants.mjs`).
- [x] `pnpm run verify:estate` (`scripts/verify-estate-contracts.mjs`).
- [x] `pnpm run smoke:app` (`scripts/smoke-ssr.mjs` — Next.js 16 SSR + BFF proxy).
- [x] `pnpm run smoke:portals` (`scripts/smoke-portals.mjs` — Astro 5 public portals).
- [x] Live Postgres 18 `FORCE RLS` E2E (`phase0`, `phase1`, `phase2`, `phase3` + CLI `migrate/seed/export/query`).

## Publishing Steps
1. Tag release: `git tag -a v0.1.0 -m "Archway CRM v0.1.0"`
2. Push branch and tag to `github.com/Archway-AI/archway-crm` after CI green.
3. Publish GitHub Release from `CHANGELOG.md`.
