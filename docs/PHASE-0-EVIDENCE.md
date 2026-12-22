# Phase 0 Verification Evidence

Date: 2026-12-22

## Gate Results

| Gate | Command / Harness | Result |
|---|---|---|
| Rust formatting & lints | `cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings` (Rust 1.100.1) | **PASS** (0 warnings) |
| Rust unit tests | `cargo test --workspace` (`crates/crm-kernel`) | **PASS** (4/4 passed) |
| WASM build & parity | `crm_kernel.wasm` (`387 KiB`, raw linear memory ABI) + `@archwayai/crm-kernel-wasm` parity/fuzz suite | **PASS** (3/3 suites, 0 fuzz escapes) |
| License & OSS invariants | `node scripts/check-invariants.mjs` + `cargo metadata` license check | **PASS** (27 SQL tables w/ `FORCE RLS`, 0 raw credential cols, 0 `ee/` dirs, 21 npm packages + 25 Rust crates strictly permissive) |
| TypeScript build & strict typecheck | `pnpm -r build && pnpm -r typecheck` across all 9 workspace packages | **PASS** |
| Archway Flows contract parity | `archway-flows` `validateExtensionManifest(packages/flow-extension/crm.manifest.json)` | **PASS** (`ok: true`, 0 findings, `sha256:9098ba839872d18587dbb4ea2a6706d54e8d5eff4ba4f8861e915bff621ea05a`) |
| Live Postgres 18 `FORCE RLS` Phase 0 Proving Flow | `CRM_REQUIRE_PG=1 pnpm run test` against `postgres:18-alpine` connected strictly as least-privilege `crm_app` (`NOSUPERUSER NOBYPASSRLS`) | **PASS** (`104.77 ms` end-to-end across all 11 checks) |
| Live CLI GitOps `apply` | `node packages/cli/dist/index.js apply packs/b2b-core.crm.json --org org_cli_test --dry-run=false` as `crm_app` | **PASS** (`revision: cfg_ad27b8c8bd0175ce`) |
