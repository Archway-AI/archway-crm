# Runtime benchmarks

This document records measured end-to-end loopback HTTP, PostgreSQL 18.7 `FORCE ROW LEVEL SECURITY`, and Rust/WASM `crm-kernel` performance for Archway CRM `v2.7.0` using `scripts/bench-runtime.mjs` and `scripts/benchmark-scale.mjs`.

## Benchmark framing summary

Report both speedups together whenever citing `POST /v1/search/hybrid` across the 500,000-activity dataset (`8.73 ms` p50 under warm PostgreSQL shared buffers and selective `0.01%` queries):

- **Paired migration `0041` speedup (`69.51x`).** Interleaved A/B comparison on fixed application code between `before_0039` (`0001..0038`, `606.81 ms` p50) and `after_0039` (`0001..0041`, `8.73 ms` p50).
- **Historical end-to-end speedup (`206.5x`).** Comparison against the earlier unoptimized `1,802.49 ms` p50 baseline before the `hybridSearch` query rewrite and migration `0041` GIN `BitmapOr` resolver.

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

## 25,000-people / 5,000-deal / 500,000-activity PostgreSQL 18.7 scale benchmark

Measured on 2027-01-02 (`2027-01-02T02:59:25Z`) using `scripts/benchmark-scale.mjs --scale full --compare-0039 --runs 25` on top of `origin/main` (`53b8ca3`) with migration `0041` (`public.crm_hybrid_search_candidate_ids`), the `packages/db/src/search.ts` GIN candidate-ID join and bounded fallback, and the paired SQL pushdowns in `packages/db/src/suppressions.ts` and `packages/db/src/domains/revenue-analytics.ts`.

### Scale test topology and methodology

- **Single-host locality (zero SSH tunnel RTT).** Both the loopback HTTP API server (`http.createServer(getRequestListener(app.fetch))` on `127.0.0.1:0`) and PostgreSQL `18.7 (Homebrew)` (`127.0.0.1:5432`) ran natively on the same Apple M6 host (12 CPU cores, 32 GiB RAM, `darwin` `arm64`, Node `v26.15.0`). PostgreSQL ran with `shared_buffers = 128MB`, `work_mem = 4MB`, and `effective_cache_size = 4GB`.
- **Host load and interleaved comparison.** One-minute load average moved from `2.15` before timing to `3.01` after timing across 12 cores (`[2.15, 3.03, 5.93]` to `[3.01, 3.10, 5.69]`). The `--compare-0039` flag provisioned both isolated databases simultaneously (`before_0039` on migrations `0001..0038` with 103 `FORCE RLS` tables and 293 indexes, and `after_0039` on migrations `0001..0041` with 111 `FORCE RLS` tables and 348 indexes) and **interleaved every timed iteration A, B, B, A** so both sides saw identical background load.
- **Baseline `SELECT 1` RTT.** Measured over 25 samples as the disposable least-privilege `NOSUPERUSER NOBYPASSRLS` runtime role before seeding.
  - `before_0039` returned `0.061 ms` p50 (`0.088 ms` p95, `0.098 ms` p99, range `0.048 to 0.098 ms`).
  - `after_0039` returned `0.053 ms` p50 (`0.064 ms` p95, `0.075 ms` p99, range `0.044 to 0.075 ms`).
- **Deterministic dataset and seed duration.** PostgreSQL 18.7 seeded all rows server-side with `generate_series(...)`, then ran `VACUUM ANALYZE` on all 14 seeded tables and `CHECKPOINT` before timing.
  - Verified row counts were `5,000` companies, `25,000` people (`2%` non-empty `emails_json`, `2%` non-empty legacy `custom_fields`, `96%` sparse defaults), `5,000` deals (`1,000` per open stage across `qualification`, `discovery`, `proposal`, `negotiation`, plus `500` `closed_won` and `500` `closed_lost`), `500,000` activities (with `500` activities for the hot contact spread uniformly every 1,000th row across the 2-year table), `10,000` record links, `2,500` deal line items, `2,000` custom `subscription` records, and `8,000` `crm_field_index` rows.
  - Seed plus `VACUUM ANALYZE` took `19.11 s` (`1.45 s` `VACUUM ANALYZE`) on `before_0039` and `28.37 s` (`1.15 s` `VACUUM ANALYZE`) on `after_0039`.
- **Correctness and zero errors.** Every timed call validated non-empty, exact business counts inside the timed region (`totals.dealCount === 5000`, `hasMore === true`, 25 deals per deep page-20 cursor, 100 activities in person 360 context, `openDealsCount === 4000`, 50 people rows, 40 matching `QUANTUM` subscriptions, non-empty renewals and hybrid hits, at least 80 resolved email identities, and `syncedCount === 100`). Total errors across both sides were `0` (`errors: 0`).
- **Cache disclosure.** All HTTP tables below measure warm PostgreSQL shared buffers (`128MB`) and warm macOS OS page cache after the separate cold request (`Cold (ms)`). On `after_0039`, every measured query finishes with `0` shared reads in `EXPLAIN (ANALYZE, BUFFERS)`. On `before_0039`, sequential scans of `crm_activities` (`500,000` rows, larger than `128MB` shared buffers) spill to OS page cache reads (`6,998` to `7,562` shared read blocks per full scan).

### End-to-end latency on `after_0039` (`0001..0041`, 500k activities)

Measured over real loopback TCP on Apple M6 against local PostgreSQL 18.7 (`SELECT 1` p50 `0.053 ms`, `errors: 0` on every workload).

| Workload | Warm runs | Cold (ms) | Warm avg (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min to Max (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `GET /v1/pipelines/sales/board?stage_limit=25` | 25 | 18.02 | 18.25 | 17.76 | 23.14 | 23.69 | 15.84 to 23.69 |
| `GET /v1/pipelines/sales/stages/proposal/deals?limit=25&sort=amount_desc&cursor=page20` | 25 | 2.63 | 2.56 | 2.48 | 2.84 | 3.68 | 2.29 to 3.68 |
| `GET /v1/pipelines/sales/stages/proposal/deals?limit=25&sort=updated_desc&cursor=page20` | 25 | 1.89 | 2.19 | 2.18 | 2.39 | 3.07 | 1.84 to 3.07 |
| `GET /v1/objects/person/records/:hotId/context` (top-100 of 500k activities) | 25 | 13.99 | 4.07 | 3.69 | 7.73 | 8.44 | 2.81 to 8.44 |
| `GET /v1/today` (25 recent of 500k activities + 5k deals SQL agg) | 25 | 15.86 | 10.61 | 10.34 | 11.16 | 19.18 | 9.68 to 19.18 |
| `POST /v1/objects/person/query` (`LIMIT 50` default sort over 25k people) | 25 | 5.01 | 2.10 | 1.99 | 2.81 | 2.87 | 1.72 to 2.87 |
| `POST /v1/objects/subscription/query` (`ILIKE` over 8k `crm_field_index` rows) | 25 | 2.69 | 1.71 | 1.64 | 1.89 | 3.33 | 1.41 to 3.33 |
| `GET /v1/analytics/renewals` (5k companies + 5k deals + 2.5k line items) | 25 | 7.43 | 5.73 | 5.52 | 8.35 | 8.64 | 4.98 to 8.64 |
| `revenue.getAuthoritativePipelineSummary` (5k deals SQL aggregate) | 25 | 9.27 | 9.16 | 9.00 | 10.30 | 10.47 | 8.67 to 10.47 |
| `POST /v1/agent/ask/v2` (grounded pipeline summary) | 15 | 156.77 | 143.24 | 142.85 | 154.96 | 154.96 | 134.90 to 154.96 |
| `POST /v1/search/hybrid` (FTS + trigram across 500k activities) | 25 | 16.79 | 9.31 | 8.73 | 10.12 | 21.63 | 7.58 to 21.63 |
| `resolvePeopleByEmailIdentities` (100 emails vs 25k people) | 25 | 6.21 | 2.92 | 2.82 | 3.41 | 3.91 | 2.68 to 3.91 |
| `ingestMailboxMessages` (100 emails vs 25k people + activity writes) | 10 | 25.15 | 16.07 | 15.72 | 18.13 | 18.13 | 14.56 to 18.13 |

### Before-`0039` (`0001..0038`) vs after-`0039` (`0001..0041`) interleaved comparison

Both databases ran identical application code and identical 500k-activity data, interleaved per iteration so shared-host jitter affected both equally. On `before_0039` (`0001..0038`), `hybridSearch` omits `CROSS JOIN q` and `NOT $9::boolean OR`, so it already dropped from the earlier `1,802.49 ms` p50 baseline to `606.81 ms` p50, while still falling back to `Seq Scan (crm_activities)` because migration `0041` is absent. On `after_0039` (`0001..0041`), migration `0041` activates all GIN FTS and trigram indexes and drops p50 another `69.51x` to `8.73 ms` (`206.5x` faster than the `1,802.49 ms` baseline).

| Workload | Before p50 (ms) | After p50 (ms) | p50 speedup | Before p95 (ms) | After p95 (ms) | p95 speedup | Verdict |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `POST /v1/search/hybrid` | 606.81 | 8.73 | **69.51x** | 641.20 | 10.12 | **63.36x** | Faster (`crm_hybrid_search_candidate_ids` unlocks GIN `BitmapOr` across 500k activities; `206.5x` faster than the prior `1,802.49 ms` baseline) |
| `POST /v1/objects/person/query` (`LIMIT 50`) | 13.10 | 1.99 | **6.58x** | 13.86 | 2.81 | **4.93x** | Faster (`crm_people_org_created_id_idx` removes 25k-row `Seq Scan`) |
| `GET /v1/analytics/renewals` | 34.66 | 5.52 | **6.28x** | 35.52 | 8.35 | **4.25x** | Faster (all 3 `0039` indexes hit: companies, deals, lateral line items) |
| `GET /v1/today` | 46.59 | 10.34 | **4.51x** | 47.79 | 11.16 | **4.28x** | Faster (`crm_activities_org_occurred_id_idx` removes 500k-row `Seq Scan`) |
| `resolvePeopleByEmailIdentities` (100 emails) | 8.75 | 2.82 | **3.10x** | 9.47 | 3.41 | **2.78x** | Faster (partial indexes skip 96% sparse people rows; 54x faster than pre-pushdown `152.6 ms` correlated `EXISTS`) |
| `ingestMailboxMessages` (100 emails) | 26.85 | 15.72 | **1.71x** | 62.15 | 18.13 | **3.43x** | Faster; remaining ~13 ms bound by 100-row activity inserts and GIN index maintenance |
| `GET /v1/pipelines/sales/stages/proposal/deals` (`amount_desc`, page 20) | 2.54 | 2.48 | 1.02x | 3.63 | 2.84 | 1.28x | No measurable difference at p50 (pre-`0039` `crm_deals_pipeline_stage_amount_idx` already served bitmap scan) |
| `GET /v1/pipelines/sales/stages/proposal/deals` (`updated_desc`, page 20) | 2.07 | 2.18 | 0.95x | 3.23 | 2.39 | 1.35x | Within noise at p50 (pre-`0039` `crm_deals_org_updated_idx` already served index scan) |
| `GET /v1/pipelines/sales/board?stage_limit=25` | 17.32 | 17.76 | 0.98x | 21.77 | 23.14 | 0.94x | No measurable difference in single-tenant DB (aggregates 100% of 5k deals) |
| `GET /v1/objects/person/records/:hotId/context` | 3.64 | 3.69 | 0.99x | 8.33 | 7.73 | 1.08x | Within noise (`crm_activities_org_rec_occurred_id_idx` adds `id DESC` tiebreaker over pre-`0039` `crm_activities_org_rec_idx`) |
| `POST /v1/objects/subscription/query` (`ILIKE`) | 1.66 | 1.64 | 1.01x | 2.55 | 1.89 | 1.35x | No measurable difference at 2k rows/field (PG 18 picks `Index Only Scan` on `crm_fi_text_idx`) |
| `revenue.getAuthoritativePipelineSummary` | 8.97 | 9.00 | 1.00x | 9.47 | 10.30 | 0.92x | No measurable difference in single-tenant DB (aggregates 100% of 5k deals) |
| `POST /v1/agent/ask/v2` | 148.40 | 142.85 | 1.04x | 160.24 | 154.96 | 1.03x | No measurable difference (SQL pipeline aggregate is 6.3% of request; snapshot assembly and turn writes dominate) |

### Post-timing `EXPLAIN (ANALYZE, BUFFERS)` query plans (`crm_app`, `FORCE RLS`)

Captured in a separate post-timing pass inside `BEGIN; SELECT set_config('app.org_id', $1, true); ... ROLLBACK;` on the exact SQL statements executed by each endpoint so profiling never perturbed HTTP latencies. `hybrid_search_500k_activities_gin_inner` captures the inner `crm_activities` GIN query executed by `public.crm_hybrid_search_candidate_ids` as the definer owner role.

| Query | Before plan (ms) | Before exec (ms) | Before hit / read | After plan (ms) | After exec (ms) | After hit / read | After key scan nodes (`crm_app` `FORCE RLS`) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `hybrid_search_500k_activities` | 0.671 | 603.603 | 7,515 / 6,998 | 0.547 | 4.839 | 1,370 / 0 | `Function Scan (crm_hybrid_search_candidate_ids)`, `Index Scan (crm_activities_pkey, crm_deals_org_id_id_key, crm_companies_org_id_id_key, crm_people_pkey)` |
| `hybrid_search_500k_activities_gin_inner` | n/a | n/a | n/a | 0.522 | 2.078 | 352 / 0 | `Bitmap Heap Scan (crm_activities)`, `Bitmap Index Scan (crm_activities_fts_idx)`, `Bitmap Index Scan (crm_activities_summary_trgm_idx)` |
| `today_briefing_500k_activities` | 0.836 | 49.521 | 5,755 / 7,562 | 0.706 | 6.910 | 394 / 0 | `Index Scan (crm_activities_org_occurred_id_idx)`, `Seq Scan (crm_deals)` |
| `person_query_default_sort_25k` | 0.027 | 11.012 | 757 / 0 | 0.024 | 0.023 | 9 / 0 | `Index Scan (crm_people_org_created_id_idx)` |
| `renewal_radar_source_data` | 0.095 | 30.599 | 17,912 / 0 | 0.110 | 2.355 | 1,131 / 0 | `Index Scan (crm_companies_org_arr_updated_idx)`, `Index Scan (crm_deals_org_updated_id_idx)`, `Index Scan (crm_deal_line_items_org_deal_idx)` |
| `resolve_email_identities_100_vs_25k` | 0.261 | 7.524 | 2,651 / 0 | 0.360 | 2.072 | 1,924 / 0 | `Index Scan (crm_people_org_email_uidx)`, `Index Scan (crm_people_nonempty_emails_json_idx)`, `Index Scan (crm_people_nonempty_custom_fields_idx)` |
| `person_360_context_500k_activities` | 0.262 | 0.830 | 292 / 0 | 0.312 | 0.859 | 291 / 0 | `Index Scan (crm_people_pkey)`, `Index Scan (crm_activities_org_rec_occurred_id_idx)`, `Bitmap Index Scan (crm_record_links_src_idx, crm_record_links_tgt_idx)` |
| `pipeline_stage_deep_cursor_updated_desc` | 0.190 | 0.295 | 127 / 0 | 0.207 | 0.307 | 127 / 0 | `Index Scan (crm_deals_org_updated_idx)`, `Index Scan (crm_companies_pkey)`, `Index Only Scan (crm_record_links_src_idx)` |
| `pipeline_stage_deep_cursor_amount_desc` | 0.206 | 1.035 | 391 / 0 | 0.337 | 1.060 | 391 / 0 | `Bitmap Index Scan (crm_deals_pipeline_stage_amount_idx)`, `Bitmap Heap Scan (crm_deals)`, `Index Only Scan (crm_record_links_src_idx)` |
| `subscription_query_ilike_field_index` | 0.104 | 0.286 | 159 / 0 | 0.112 | 0.275 | 156 / 0 | `Index Only Scan (crm_fi_text_idx)`, `Index Scan (crm_custom_records_pkey)` |
| `pipeline_board_paginated` | 0.323 | 12.476 | 666 / 0 | 0.403 | 12.727 | 666 / 0 | `Seq Scan (crm_deals)`, `Seq Scan (crm_companies)`, `Index Only Scan (crm_record_links_src_idx)` |
| `authoritative_pipeline_summary_5k` | 0.234 | 9.447 | 298 / 0 | 0.237 | 9.292 | 298 / 0 | `Seq Scan (crm_deals)`, `Seq Scan (crm_companies)` |

### What limits the 500k-activity scale numbers

- **Why PostgreSQL 18 blocked GIN hybrid search under `FORCE ROW LEVEL SECURITY` and how migration `0041` solved it.** Inspecting `pg_proc` on PostgreSQL 18.7 showed that `to_tsvector(regconfig, text)`, `ts_match_vq` (`@@`), `word_similarity_op` (`<%`), `word_similarity_commutator_op` (`%>`), `similarity_op` (`%`), `textcat` (`||`), `textlike`, and `texticlike` all have `proleakproof = false`. On `FORCE ROW LEVEL SECURITY` tables, PostgreSQL refuses to push any non-leakproof user predicate ahead of the `tenant_isolation` security barrier into an index scan, forcing `Seq Scan (crm_activities)` even with `SET enable_seqscan = off`. Migration `0041` (`sql/0041_hybrid_search_gin_rls.sql`) adds a hardened `SECURITY DEFINER` candidate-ID resolver (`public.crm_hybrid_search_candidate_ids`, pinned to `SET search_path = pg_catalog, pg_temp`, revoked from `PUBLIC`, fail-closed on `public.archway_org_id()`, enforcing `org_id`, `archived_at IS NULL`, and within-tenant visibility before `LIMIT`, returning only `(object_slug, record_id)` UUIDs). `packages/db/src/search.ts` joins those candidate UUIDs back through `public.crm_*` as `crm_app` under `FORCE ROW LEVEL SECURITY`. Total SQL execution dropped `124.7x` from `603.603 ms` (`14,513` buffers, `6,998` shared reads) to `4.839 ms` (`1,370` hits, `0` reads), and HTTP p50 dropped `69.51x` from `606.81 ms` to `8.73 ms` (`206.5x` below the prior `1,802.49 ms` baseline).
- **What now limits `POST /v1/search/hybrid` at `8.73 ms` p50 (range `7.58 to 21.63 ms`, 25 runs).** SQL planning (`0.55 ms`) and execution (`4.84 ms`) take `5.39 ms` (`61.7%` of p50), split across the 500k-activity GIN `BitmapOr` scan (`2.08 ms`, `17` hits on `crm_activities_fts_idx` and `282` hits on `crm_activities_summary_trgm_idx`), the remaining 5 GIN scopes inside `crm_hybrid_search_candidate_ids` (`~1.7 ms`), and the outer `FORCE RLS` primary-key lookups for 115 matched rows (`~1.0 ms`). JavaScript 128-dimension semantic vectorization and RRF fusion in `computeHybridRrfRanking` take `0.77 ms` p50 (`8.8%` of p50, measured over 50 runs on 115 candidates). The remaining `~2.57 ms` (`29.4%`) is Hono HTTP framing, parallel `resolveActorPolicy` and `searchSemanticEmbeddings` calls, and `pg` transaction setup. This measurement tests a selective term (`QuantumScale` matches 50 of 500,000 activities, `0.01%`). Common words matching tens of thousands of activities will scan larger GIN posting lists before `LIMIT 50`. Zero-match fallback queries are bounded to `250` recent activities via `crm_activities_org_occurred_id_idx` (`Index Only Scan` / `Index Scan`, zero sequential scans) and `200` recent rows per other table.
- **`GET /v1/today` and `POST /v1/objects/person/query` drop to single-digit milliseconds once sequential scans disappear.** Before `0039`, `/v1/today` scanned all 500,000 rows of `crm_activities` (`13,317` buffer touches, `49.52 ms` SQL exec) to fetch 25 recent items. With `crm_activities_org_occurred_id_idx`, SQL exec dropped to `6.91 ms` (`394` shared hits, `0` reads), cutting HTTP p50 `4.51x` (`46.59 ms` to `10.34 ms`). On `POST /v1/objects/person/query`, `crm_people_org_created_id_idx` dropped SQL exec from `11.01 ms` (`757` hits) to `0.023 ms` (`9` hits), cutting HTTP p50 `6.58x` (`13.10 ms` to `1.99 ms`).
- **Lateral line-item probing plus three `0039` indexes cut `GET /v1/analytics/renewals` by `6.28x`.** Replacing the full-table `GROUP BY deal_id` join in `getRenewalRadarSourceData` with `LEFT JOIN LATERAL (... WHERE org_id = d.org_id AND deal_id = d.id)` paired with `crm_companies_org_arr_updated_idx`, `crm_deals_org_updated_id_idx`, and `crm_deal_line_items_org_deal_idx` reduced buffer touches from `17,912` to `1,131` (`15.8x` reduction), SQL exec from `30.60 ms` to `2.36 ms`, and HTTP p50 from `34.66 ms` to `5.52 ms`.
- **Lateral hash-join extraction plus partial JSONB indexes cut 100-email contact resolution to `2.82 ms`.** Rewriting the `emails_json` and `custom_fields` branches in `buildCanonicalEmailIdentityMatchesSql` as `CROSS JOIN LATERAL` extractions hash-joined against `targets` combined with migration `0039`'s partial indexes (`crm_people_nonempty_emails_json_idx` and `crm_people_nonempty_custom_fields_idx`) dropped `resolvePeopleByEmailIdentities` p50 `3.10x` from `8.75 ms` to `2.82 ms` (`2.07 ms` SQL exec), and `ingestMailboxMessages` p50 `1.71x` from `26.85 ms` to `15.72 ms`.
- **Per-stage pagination bounds Pipeline Kanban at `17.76 ms` p50 for 5,000 deals.** Returning 25 deals per stage (150 deals total) plus exact SQL currency aggregates across all 5,000 deals keeps board latency at `17.76 ms` p50, and deep page-20 stage cursors serve in `2.18 ms` (`updated_desc`) and `2.48 ms` (`amount_desc`). In a single-tenant database where 100% of `crm_deals` belongs to one org (~180 heap pages), PostgreSQL prefers sequential scans for whole-pipeline aggregates (`9.00 ms` p50). Multi-tenant databases use `crm_deals_pipeline_agg_cover_idx` to skip other tenants.
- **Why `subscription` `ILIKE` picked `crm_fi_text_idx` over `crm_fi_val_text_trgm_idx` at 8k rows.** With 4 indexed fields across 2,000 subscriptions, the `subscription_code` field holds 2,000 entries (~12 B-tree leaf pages), and PostgreSQL 18 cannot push non-leakproof `ILIKE` (`texticlike`) into GIN under `FORCE ROW LEVEL SECURITY`. PostgreSQL chose an `Index Only Scan` on `crm_fi_text_idx` (`0.275 ms`, `156` hits) using the leakproof `(org_id, object_id, field_id)` prefix and filtered `val_text ILIKE` in memory.

## Workload scope and planned scale benchmarks

The measurements above cover both small/mid-sized workspaces over a LAN SSH tunnel (`500` and `5,000` companies) and a single-host `25,000`-people / `5,000`-deal / `500,000`-activity PostgreSQL 18.7 workload with `FORCE ROW LEVEL SECURITY` and `EXPLAIN (ANALYZE, BUFFERS)` plans.

Larger workload validation remains planned post-release benchmark work (not yet measured or claimed):

- **Multi-tenant enterprise dataset:** 50,000 companies, 250,000 contacts, and 1,000,000+ activities across multiple isolated tenants under `FORCE ROW LEVEL SECURITY` with cold-disk cache eviction tests.
- **High-cardinality custom fields:** 100,000+ `crm_field_index` rows per field validating GIN trigram crossover on `crm_fi_val_text_trgm_idx`.
- **Mixed concurrent read, write, and background sync load:** sustained directory queries, paginated pipeline reads, chunked CSV imports, mailbox sync ticks, and cadence advancement running simultaneously across worker and API instances.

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

Run the 5,000-company / 25,000-people / 5,000-deal / 500,000-activity PostgreSQL 18 scale benchmark with apples-to-apples before-`0039` vs after-`0039` interleaved comparison and `EXPLAIN (ANALYZE, BUFFERS)` capture (automatically creates and drops disposable databases and least-privilege roles on exit):

```sh
pnpm run bench:scale -- --scale full --compare-0039 --runs 25 --json-out /tmp/bench-scale-full.json
```

Use `--scale smoke --compare-0039 --runs 5` for a 10x-smaller (~15 second) local sanity run, or pass `--admin-url postgres://<user>@127.0.0.1:5432/postgres` to target a custom PostgreSQL 18 instance.

Run the legacy 500-company and 5,000-company runtime benchmark:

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
