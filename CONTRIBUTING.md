# Contributing to Archway CRM

## Requirements

- Node.js `>=24.0.0`
- pnpm `>=10.0.0`
- Rust stable toolchain (`edition = "2024"`, `wasm32-unknown-unknown` target)
- Docker with Postgres 18 (`postgres:18-alpine`) for database integration tests

## Licensing & Engineering Invariants

All contributions are licensed under [Apache License 2.0](./LICENSE). Dependencies must remain strictly permissive (`Apache-2.0`, `MIT`, `BSD`, `ISC`, `PostgreSQL`). Do not introduce AGPL/GPL/SSPL/EE code or `ee/`/`enterprise/` directories.

Sign off every commit with `git commit -s` to include the Developer Certificate of Origin (`Signed-off-by`) trailer.

Run before submitting changes:

```sh
pnpm run wasm:build
pnpm -r build
pnpm -r typecheck
CRM_REQUIRE_CARGO=1 node scripts/check-invariants.mjs
pnpm run test
```
