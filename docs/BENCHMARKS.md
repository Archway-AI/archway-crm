# Runtime benchmarks

This document records measured end-to-end loopback HTTP, PostgreSQL 18.7 `FORCE ROW LEVEL SECURITY`, and Rust/WASM `crm-kernel` performance for Archway CRM `v2.7.0` using `scripts/bench-runtime.mjs`.

## Test topology and methodology

All numbers below come from 5 consecutive runs on 2027-01-01 against a fresh isolated PostgreSQL 18.7 database per run. Each run dropped its temporary database and temporary least-privilege role on exit.

- **API and client host.** Apple M3 (8 CPU cores, 24 GiB RAM, `darwin` `arm64`), Node `v26.8.2`, pnpm `11.21.0`, `crm_kernel.wasm` binary size 391,624 bytes (`wasm32-unknown-unknown --release`). Load average on the API host ranged from `6.03` down to `4.15` on 8 cores across the 5 trials.
- **Database host.** PostgreSQL `18.7 (Homebrew)` on an Apple M6 PostgreSQL 18.7 host over LAN SSH tunnel (12 CPU cores, 32 GiB RAM), measured on migrations `0001` through `0030` across all 93 `FORCE ROW LEVEL SECURITY` tables. Migrations `0031` (`crm_rest_idempotency_keys`), `0032` (`crm_buyer_effect_outbox`), `0033` (`crm_agent_mutation_budgets` and non-reclaimable `receipt_uncertain` idempotency state), `0034` (mailbox threading columns on `crm_mailbox_sync_events`, `crm_outbound_mail_intents`, and `crm_mailbox_daily_sends`), `0035` (`crm_deals_validate_pipeline_stage` trigger, `crm_email_suppressions`, `crm_contact_email_identities`, `crm_import_manifests`, and `crm_import_manifest_rows`), `0036` (`cadence_send` proposal deduplication index `crm_agent_proposals_pending_cadence_step_uidx`, `crm_cadence_runs.origin_actor_type`, and `rest_idempotency_key` linkage columns on `crm_quotes`, `crm_bookings`, and `crm_import_manifests`), `0037` (`crm_import_manifest_chunks` atomic per-chunk import receipts, `crm_deals.won_at` UTC win timestamp, and `crm_quotes` `delivery_uncertain` status plus `pricing_metadata_json`), and `0038` (`crm_agent_proposals` typed Ask proposal kinds, execution lifecycle statuses, and `crm_agent_proposals_ask_action_uidx` deduplication index), bringing the release candidate to 103 `FORCE ROW LEVEL SECURITY` tables across 38 SQL migrations (38-file digest `9e16af7a4d8767a685488ec0b24419442a23d5ddbddc79b8e1c8cacc96902a2b`), were added afterward for write-path safety, suppression durability, import manifests, cadence governance, typed Ask execution, historical win attribution, and crash-safe idempotency reconciliation and do not sit on the measured read paths. All runtime operations connected as a least-privilege `NOSUPERUSER NOBYPASSRLS` application role verified at startup via `assertNonPrivilegedRuntimeRole`.
- **Network topology caveat.** Every HTTP measurement used real loopback TCP (`http.createServer` via `@hono/node-server` on `127.0.0.1:0` with Node `fetch()`, not in-process `app.request()`). Database queries traveled from the API host to PostgreSQL 18.7 over an encrypted LAN SSH tunnel (`127.0.0.1:15439` to `127.0.0.1:5432`). Baseline `SELECT 1` ping latency across this tunnel was `3.69 ms` p50 (range `3.62 to 4.07 ms`, `5.00 ms` p95, `6.03 ms` p99). Same-host deployments remove that LAN and SSH overhead, while cloud multi-AZ or managed-Postgres deployments add their own network latency.
- **Multi-scale datasets.** Each trial seeded two isolated tenants under `FORCE RLS` using the `b2b-core` configuration pack:
  - **500-company tenant.** 500 companies, 200 people, 60 deals, 205 custom `subscription` records (with ties and NULLs), 15 tasks, 15 activities, 1 quote, and 1 mailbox.
  - **5,000-company tenant.** 5,000 companies, 2,000 people, 600 deals, 205 custom `subscription` records, 15 tasks, 15 activities, 1 quote, and 1 mailbox.
- **Client query batch metric.** The `client_query_batches` column counts client-side JavaScript microtask query submission batches on `pg`. It measures client-side scheduling, not wire-level TCP round-trips. Earlier benchmark docs mislabeled this counter as "1 pipelined TCP round-trip". That claim has been removed because the `SELECT 1` baseline (`3.69 ms`) versus `POST /v1/objects/company/query` (`7.21 ms` to `9.05 ms` p50) proves multiple wire exchanges occur even when `client_query_batches` is `1.0`.
- **Correctness and error checks.** Every timed operation parsed and validated its HTTP response body or repository return count inside the timed region. Total errors across all 5 trials were `0` (`errors: 0`).
- **Reporting format.** Tables report the median across the 5 trials for cold (first uncached request), warm average (plus min to max range of trial averages), p50, p95, and p99 latency.

## End-to-end loopback HTTP latency at 500 companies

Measured over real loopback HTTP TCP (`http.createServer` + `fetch()`) against PostgreSQL 18.7 over the LAN SSH tunnel (`SELECT 1` p50 `3.69 ms`).

| Operation | Warm runs per trial | Cold (ms) | Warm avg (ms, median of 5) | Warm avg range (ms) | p50 (ms) | p95 (ms) | p99 (ms) | `client_query_batches` | SQL statements |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| `GET /v1/today` | 25 | 33.84 | 11.41 | 10.80 to 12.39 | 10.93 | 13.72 | 19.93 | 1.0 | 3.0 |
| `GET /v1/pipelines/board` | 25 | 11.35 | 9.80 | 8.92 to 11.80 | 9.84 | 11.19 | 11.27 | 1.0 | 3.0 |
| `POST /v1/objects/company/query` | 25 | 13.79 | 7.35 | 6.79 to 12.02 | 7.21 | 8.89 | 10.80 | 1.0 | 3.0 |
| `POST /v1/objects/subscription/query` | 25 | 11.63 | 14.33 | 10.63 to 34.91 | 12.16 | 24.53 | 24.65 | 1.0 | 3.0 |
| `GET /v1/objects/company/records/:id/context` | 25 | 30.50 | 10.36 | 7.33 to 10.64 | 9.77 | 13.98 | 14.11 | 3.0 | 9.0 |
| `GET /v1/objects/deal/records/:id/context` | 25 | 11.78 | 8.68 | 7.83 to 10.50 | 8.40 | 10.88 | 13.54 | 2.0 | 6.0 |
| `GET /v1/shell` (5s per-actor TTL cache) | 25 | 6.03 | 0.46 | 0.41 to 0.87 | 0.46 | 0.57 | 0.59 | 0.0 | 0.0 |
| `GET /v1/metadata` (15s per-org TTL cache) | 25 | 9.61 | 0.67 | 0.49 to 1.03 | 0.55 | 1.28 | 1.43 | 0.0 | 0.0 |
| `repo.getMetadata` (uncached PG18) | 25 | 6.23 | 6.06 | 6.02 to 6.27 | 5.93 | 6.91 | 7.85 | 1.0 | 3.0 |
| `POST /v1/objects/company/records` | 15 | 19.05 | 12.68 | 12.20 to 13.37 | 11.34 | 23.18 | 23.18 | 9.3 | 19.7 |

## End-to-end loopback HTTP latency at 5,000 companies

Measured on the 5,000-company, 2,000-person, 600-deal, and 205-subscription tenant under the same topology (`SELECT 1` p50 `3.69 ms`).

| Operation | Warm runs per trial | Cold (ms) | Warm avg (ms, median of 5) | Warm avg range (ms) | p50 (ms) | p95 (ms) | p99 (ms) | `client_query_batches` | SQL statements |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| `GET /v1/today` | 25 | 40.85 | 28.47 | 27.89 to 32.31 | 28.44 | 30.09 | 31.57 | 1.0 | 3.0 |
| `GET /v1/pipelines/board` | 25 | 29.71 | 30.57 | 30.02 to 31.29 | 30.25 | 32.98 | 34.08 | 1.0 | 3.0 |
| `POST /v1/objects/company/query` | 25 | 9.84 | 9.02 | 8.96 to 9.75 | 9.05 | 10.39 | 11.00 | 1.0 | 3.0 |
| `POST /v1/objects/subscription/query` | 25 | 11.58 | 11.69 | 11.38 to 12.50 | 11.51 | 13.45 | 14.33 | 1.0 | 3.0 |
| `GET /v1/objects/company/records/:id/context` | 25 | 11.00 | 7.75 | 7.38 to 10.43 | 7.73 | 10.26 | 12.55 | 3.0 | 9.0 |
| `GET /v1/objects/deal/records/:id/context` | 25 | 9.12 | 8.58 | 7.39 to 11.73 | 8.26 | 9.96 | 11.94 | 2.0 | 6.0 |
| `GET /v1/shell` (5s per-actor TTL cache) | 25 | 5.65 | 0.60 | 0.32 to 0.71 | 0.55 | 0.83 | 0.93 | 0.0 | 0.0 |
| `GET /v1/metadata` (15s per-org TTL cache) | 25 | 8.30 | 0.52 | 0.42 to 0.60 | 0.49 | 0.72 | 0.96 | 0.0 | 0.0 |
| `repo.getMetadata` (uncached PG18) | 25 | 6.62 | 6.11 | 5.94 to 17.70 | 6.00 | 6.84 | 7.10 | 1.0 | 3.0 |
| `POST /v1/objects/company/records` | 15 | 15.85 | 11.89 | 10.82 to 13.57 | 11.68 | 15.18 | 15.18 | 9.1 | 19.5 |

## Concurrent HTTP reads (8 concurrent callers)

Each trial ran 1 warmup wave followed by 5 waves of 8 concurrent `fetch()` requests (40 requests per endpoint per trial) over loopback HTTP TCP.

| Dataset scale | Operation | Requests per trial | Avg (ms, median of 5) | Avg range (ms) | p50 (ms) | p95 (ms) | p99 (ms) |
| --- | --- | ---: | ---: | --- | ---: | ---: | ---: |
| 500 companies (60 deals) | `POST /v1/objects/company/query` (8 concurrent) | 40 | 12.99 | 12.09 to 14.30 | 13.58 | 16.00 | 16.10 |
| 500 companies (60 deals) | `GET /v1/pipelines/board` (8 concurrent) | 40 | 15.63 | 14.15 to 18.00 | 16.14 | 18.99 | 19.20 |
| 5,000 companies (600 deals) | `POST /v1/objects/company/query` (8 concurrent) | 40 | 14.88 | 12.50 to 15.40 | 15.19 | 16.74 | 17.76 |
| 5,000 companies (600 deals) | `GET /v1/pipelines/board` (8 concurrent) | 40 | 63.32 | 55.02 to 67.95 | 63.09 | 92.42 | 93.68 |

## Bulk repository operations

Measured directly on the repository layer against the 500-company tenant over the LAN SSH tunnel. `previewCsvDedupe` runs immediately after 5 `batchUpsert` iterations (each adding 125 new companies), so it scans both seeded and newly inserted companies.

| Operation | Runs per trial | Cold (ms) | Warm avg (ms, median of 5) | Warm avg range (ms) | p50 (ms) | p95 (ms) | p99 (ms) | `client_query_batches` | SQL statements |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| `batchUpsert` (250 companies, 125 update + 125 insert) | 5 | 39.36 | 36.78 | 36.24 to 38.76 | 37.18 | 38.56 | 38.56 | 8.8 | 10.8 |
| `previewCsvDedupe` (250 rows vs existing companies) | 5 | 49.42 | 40.22 | 13.16 to 43.58 | 40.43 | 41.80 | 41.80 | 2.6 | 5.4 |
| `executeIncumbentMigration` (100c + 100p + 50d) | 3 | 71.72 | 71.04 | 68.96 to 75.71 | 70.49 | 72.53 | 72.53 | 11.0 | 11.0 |
| `ingestMailboxMessages` (100 emails) | 3 | 57.45 | 55.68 | 52.19 to 68.25 | 54.97 | 58.24 | 58.24 | 9.0 | 9.0 |

## Rust and WebAssembly `crm-kernel` micro-benchmark

Each trial ran 50 warmup iterations followed by 1,000 timed iterations in Node `v26.8.2` on Apple M3 through `@archwayai/crm-kernel-wasm` (`crm_kernel.wasm`, 391,624 bytes).

| Operation | Iterations per run | Avg (us, median of 5) | Avg range (us) | p50 (us) | p95 (us) | p99 (us) | Throughput (ops/s) |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| `compileViewQuery` (compound Filter AST + RBAC to SQL) | 1,000 | 20.66 | 20.24 to 28.32 | 19.83 | 26.33 | 32.08 | 48,397 |
| `evalFormula` (weighted ARR conditional expression) | 1,000 | 5.30 | 5.10 to 8.44 | 4.92 | 7.04 | 11.50 | 188,684 |
| `scoreDedupe` (fuzzy name, domain, and email match) | 1,000 | 3.79 | 3.68 to 5.04 | 3.46 | 5.08 | 7.96 | 263,691 |

## What limits the numbers

A separate diagnostic pass after trial 5 ran `EXPLAIN (ANALYZE, BUFFERS)` as the least-privilege application role on the 5,000-company dataset so profiling did not perturb the reported latencies.

- **Network and `pg` wire exchanges dominate small paginated reads.** On `POST /v1/objects/company/query` (`LIMIT 50`, `lifecycle_stage = 'customer'`) at 5,000 companies (`9.05 ms` warm p50), `EXPLAIN (ANALYZE, BUFFERS)` shows `0.632 ms` planning and `1.387 ms` execution (`2.02 ms` total inside PostgreSQL, using `InitPlan 1` for tenant scoping, `Index Scan using crm_companies_org_owner_idx`, and a 36 kB top-N heapsort across `shared hit=312`). Rust/WASM compilation takes `0.020 ms` (`0.2%`), cached loopback HTTP adds `~0.50 ms` (as measured on `GET /v1/shell`), and the remaining `~6.5 ms` (`~72%`) is wire round-trips across the LAN SSH tunnel (`SELECT 1` p50 `3.69 ms`).
- **Custom-object side-index join scales with indexed field fan-out.** On `POST /v1/objects/subscription/query` (`mrr_cents DESC NULLS LAST LIMIT 50` across 205 custom records, `11.51 ms` warm p50), `EXPLAIN (ANALYZE, BUFFERS)` shows `1.973 ms` planning and `2.720 ms` execution (`4.69 ms` total inside PostgreSQL, using `InitPlan` tenant hoisting, `Index Only Scan using crm_fi_point_cover_idx`, and a 49 kB top-N heapsort).
- **Full-board payload size limits `GET /v1/pipelines/board` and `GET /v1/today` at higher deal counts.** Increasing open deals 10x (60 deals at 500 companies to 600 deals at 5,000 companies) moved `GET /v1/pipelines/board` p50 from `9.84 ms` to `30.25 ms`, and 8 concurrent callers moved p50 to `63.09 ms` (`92.42 ms` p95). Meanwhile `POST /v1/objects/company/query` (`LIMIT 50`) moved only from `7.21 ms` to `9.05 ms` single-caller and `13.58 ms` to `15.19 ms` at 8 concurrent callers. Workspaces with thousands of concurrent open deals will need per-stage pagination on board views before reaching enterprise board scale.
- **What these benchmarks do not cover.** These runs test one API process, up to 5,000 companies and 600 deals, warm PostgreSQL shared buffers, and deterministic local adapters. They do not measure multi-hundred-thousand-row tenants, cold disk I/O after cache eviction, or third-party mail and enrichment API latency.

## Workload scope and planned scale benchmarks

The 5-trial numbers above establish baseline latency for small and mid-sized single-host loopback workspaces (`500` companies, `200` people, `60` deals and `5,000` companies, `2,000` people, `600` deals). They do not validate enterprise-scale concurrency or million-row datasets.

Larger workload validation is planned post-release benchmark work (not yet measured or claimed):

- **Large tenant dataset:** 50,000 companies, 250,000 contacts, and 1,000,000 activities under `FORCE ROW LEVEL SECURITY`.
- **High-cardinality custom fields:** multi-field filters and sorts across large `crm_field_index` side-index tables with cold and warm buffer caches.
- **Mixed concurrent read, write, and background sync load:** sustained directory queries, pipeline board reads, chunked CSV imports, mailbox sync ticks, and cadence advancement running simultaneously across worker and API instances.

## Reproduce on your machine

Build the workspace and WebAssembly kernel first:

```sh
pnpm install --frozen-lockfile
pnpm run wasm:build
pnpm -r build
```

Run the standalone Rust/WASM `crm-kernel` micro-benchmark with no PostgreSQL dependency:

```sh
node scripts/bench-runtime.mjs --wasm-only
```

Run the live loopback HTTP and PostgreSQL 18 `FORCE RLS` benchmark across 500-company and 5,000-company scales against a fresh disposable local database (requires PostgreSQL 18 on `127.0.0.1:5432` and drops the scratch database and role on exit):

```sh
set -euo pipefail
DB="archway_bench_runtime_$(date +%s)"
ROLE="crm_app_bench_$(date +%s)"
PW="bench_$(openssl rand -hex 12)"
trap 'psql -h 127.0.0.1 -p 5432 -d postgres -c "DROP DATABASE IF EXISTS $DB WITH (FORCE);" -c "DROP ROLE IF EXISTS $ROLE;" >/dev/null 2>&1 || true' EXIT
createdb -h 127.0.0.1 -p 5432 "$DB"
BENCH_ADMIN_URL="postgres://$USER@127.0.0.1:5432/$DB" \
BENCH_APP_URL="postgres://$ROLE:$PW@127.0.0.1:5432/$DB" \
BENCH_APP_ROLE="$ROLE" \
BENCH_APP_PASSWORD="$PW" \
node scripts/bench-runtime.mjs
```
