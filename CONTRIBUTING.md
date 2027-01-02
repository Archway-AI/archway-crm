# Contributing to Archway CRM

## Requirements

- Node.js `>=24.0.0`
- pnpm `>=10.0.0`
- Rust stable toolchain (`edition = "2024"`, `wasm32-unknown-unknown` target), or set `CRM_WASM_PREBUILT=1` to fetch a SHA-256-verified release WASM artifact
- Docker with Postgres 18 (`postgres:18-alpine`) for database integration tests (`pnpm run setup` starts PostgreSQL 18, runs migrations, and seeds local dev)

## Licensing and engineering invariants

All contributions are licensed under [Apache License 2.0](./LICENSE). Dependencies must remain permissive (`Apache-2.0`, `MIT`, `BSD`, `ISC`, `PostgreSQL`). Do not introduce AGPL, GPL, SSPL, or EE code or `ee/` and `enterprise/` directories.

Sign off every commit with `git commit -s` to include the Developer Certificate of Origin (`Signed-off-by`) trailer.

Run these checks before submitting changes:

```sh
pnpm run wasm:build
pnpm -r build
pnpm -r typecheck
CRM_REQUIRE_CARGO=1 pnpm run check
pnpm run check:test
pnpm run evidence:check
pnpm run test:db-loop-ratchet
pnpm run test:source-grep-ratchet
pnpm run test:canonical-helpers-ratchet
pnpm run test
```

For full release verification against live PostgreSQL 18 and headless Chromium (`64` founder journeys and `15` Playwright flows), run:

```sh
CRM_TEST_DATABASE_URL="$POSTGRES_ADMIN_URL" pnpm run verify:release
```
