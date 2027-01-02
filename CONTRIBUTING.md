# Contributing to Archway CRM

## Requirements

- Node.js `>=24.0.0`
- pnpm `>=10.0.0`
- Rust stable toolchain (`edition = "2024"`, `wasm32-unknown-unknown` target), or set `CRM_WASM_PREBUILT=1` to download a SHA-256-verified release WASM binary (defaults to `v2.6.1`; override with `CRM_WASM_RELEASE_TAG=v2.7.0` or `ARCHWAY_RELEASE_TAG=v2.7.0`)
- Docker with PostgreSQL 18 (`postgres:18-alpine`) for database integration tests

## System map

Place changes in the owning package rather than growing shared files.

| Path | Owns |
| --- | --- |
| `crates/crm-kernel` and `packages/kernel-wasm` | Filter AST to SQL compiler, formulas, dedupe scoring, and WebAssembly loader |
| `packages/contracts` | Zod request and response schemas, ISO-4217 minor-unit money, quote pricing, strict RFC-4180 CSV parsing, incumbent importers, and quote PDF generation |
| `packages/db` | PostgreSQL 18 pooling (`withOrgTx`, `withOrgRead`), migrations, Migration v2, subscriptions, merges, lists, suppressions, outbound intents, and GIN hybrid search |
| `packages/mail` | Gmail, Microsoft 365, IMAP/SMTP, Resend, AWS SES, and Google/Microsoft Calendar adapters |
| `packages/mcp` | `104`-tool MCP `2025-06-18` server, Zod-derived tool schemas, and local PostgreSQL warrants |
| `packages/workers` | PostgreSQL-polling background workers for mailbox sync, historical backfill, cadences, Apollo enrichment, Slack, and Ask |
| `apps/api` | Hono REST control plane (`apps/api/src/routes/*.ts`), OpenAPI 3.1 spec (`apps/api/src/openapi.ts`, `openapi-domain-schemas.ts`), auth, and REST idempotency |
| `apps/app` | Next.js 16 operator workspace |
| `apps/portals` | Astro 5 Buyer Deal Rooms, forms, booking portals, and pricing estimator |
| `packages/sdk`, `packages/sdk-python`, `packages/cli` | TypeScript SDK, Python SDK, and `archway-crm` CLI (`mcp-stdio`, `import`, `doctor`) |

## Minimal local dev happy path

```sh
pnpm install --frozen-lockfile
pnpm run setup
node packages/cli/dist/index.js doctor
pnpm run dev
```

`pnpm run setup` starts PostgreSQL 18 on `127.0.0.1:5441`, runs all `43` SQL migrations, provisions least-privilege `crm_app`, and seeds the local dev workspace.

## Smallest meaningful behavioral checks

Run the narrowest test suite that exercises the behavior you changed before running full workspace checks:

```sh
# Contracts, money, quote pricing, and README quote example
pnpm --filter @archwayai/crm-contracts test

# OpenAPI 3.1 contracts, modularity, and TypeScript/Python SDK route parity (342 methods, 61 excluded routes)
node --test apps/api/test/openapi-strict-response-contracts.test.mjs apps/api/test/openapi-parameter-parity.test.mjs apps/api/test/app-modularity.test.mjs
pnpm --filter @archwayai/crm-sdk test
PYTHONPATH=packages/sdk-python python3 -m unittest discover -s packages/sdk-python/tests

# Live PostgreSQL 18.7 OpenAPI runtime conformance (requires CRM_TEST_DATABASE_URL)
CRM_TEST_DATABASE_URL="$POSTGRES_ADMIN_URL" CRM_REQUIRE_PG=1 node --test apps/api/test/openapi-runtime-conformance-live-pg.test.mjs

# Operator UI behavioral unit suites
pnpm --filter @archwayai/crm-app test
```

## Licensing and engineering invariants

All contributions are licensed under [Apache License 2.0](./LICENSE). Dependencies must remain permissive (`Apache-2.0`, `MIT`, `BSD`, `ISC`, `PostgreSQL`). Do not add AGPL, GPL, SSPL, or EE code or `ee/` and `enterprise/` directories.

Sign off every commit with `git commit -s` to include the Developer Certificate of Origin (`Signed-off-by`) trailer.

Run the full pre-PR verification sequence before opening a pull request:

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

For full release verification against live PostgreSQL 18 and headless Chromium (`78` founder journeys and `16` Playwright flows), run:

```sh
CRM_TEST_DATABASE_URL="$POSTGRES_ADMIN_URL" pnpm run verify:release
```
