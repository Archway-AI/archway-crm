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

## 25,000-people / 5,000-deal / 500,000-activity PostgreSQL 18.7 scale benchmark

Measured on 2027-01-02 (`2027-01-02T01:39:39Z`) using `scripts/benchmark-scale.mjs --scale full --compare-0039 --runs 25` on top of base commit `f4282dd` with the paired SQL pushdowns in `packages/db/src/suppressions.ts` (non-empty JSONB partial-index predicates plus lateral hash-join email extraction) and `packages/db/src/domains/revenue-analytics.ts` (`LEFT JOIN LATERAL` line-item aggregation).

### Scale test topology and methodology

- **Single-host locality (zero SSH tunnel RTT).** Both the loopback HTTP API server (`http.createServer(getRequestListener(app.fetch))` on `127.0.0.1:0`) and PostgreSQL `18.7 (Homebrew)` (`127.0.0.1:5432`) ran natively on the same Apple M6 host (12 CPU cores, 32 GiB RAM, `darwin` `arm64`, Node `v26.15.0`). PostgreSQL ran with `shared_buffers = 128MB`, `work_mem = 4MB`, and `effective_cache_size = 4GB`.
- **Shared-host noise control.** Because concurrent CI and browser workloads ran on the same host (1-minute load average moved from `5.81` before timing to `13.29` after timing across 12 cores), `--compare-0039` provisioned both fresh isolated databases (`before_0039` on migrations `0001..0038`, 103 `FORCE RLS` tables, 293 indexes; `after_0039` on migrations `0001..0040`, 111 `FORCE RLS` tables, 348 indexes) simultaneously and **interleaved every timed iteration A, B, B, A** so both sides saw identical background load.
- **Baseline `SELECT 1` RTT.** Measured over 25 samples as the disposable least-privilege `NOSUPERUSER NOBYPASSRLS` runtime role before seeding:
  - `before_0039`: `0.066 ms` p50 (`0.091 ms` p95, `0.092 ms` p99, range `0.050 to 0.092 ms`).
  - `after_0039`: `0.054 ms` p50 (`0.084 ms` p95, `0.086 ms` p99, range `0.044 to 0.086 ms`).
- **Deterministic dataset and seed duration.** Seeded server-side inside PostgreSQL 18.7 via `generate_series(...)`, followed by `VACUUM ANALYZE` on all 14 seeded tables (to populate planner histograms and visibility maps) and `CHECKPOINT` (to flush dirty seed buffers before timing):
  - **Exact verified row counts:** `5,000` companies, `25,000` people (`2%` non-empty `emails_json`, `2%` non-empty legacy `custom_fields`, `96%` sparse defaults), `5,000` deals (`1,000` per open stage across `qualification`, `discovery`, `proposal`, `negotiation`, plus `500` `closed_won` and `500` `closed_lost`), `500,000` activities (with `500` activities for the hot contact spread uniformly every 1,000th row across the 2-year table), `10,000` record links, `2,500` deal line items, `2,000` custom `subscription` records, and `8,000` `crm_field_index` rows.
  - **Seed + `VACUUM ANALYZE` time:** `24.25 s` (`1.22 s` `VACUUM ANALYZE`) on `before_0039` and `19.07 s` (`1.19 s` `VACUUM ANALYZE`) on `after_0039`.
- **Correctness and zero errors.** Every timed call validated non-empty, exact business counts inside the timed region (`totals.dealCount === 5000`, `hasMore === true`, 25 deals per deep page-20 cursor, 100 activities in person 360 context, `openDealsCount === 4000`, 50 people rows, 40 matching `QUANTUM` subscriptions, non-empty renewals and hybrid hits, `>= 80` resolved email identities, and `syncedCount === 100`). Total errors across both sides were `0` (`errors: 0`).
- **Cache disclosure.** All HTTP tables below measure warm PostgreSQL shared buffers (`128MB`) and warm macOS OS page cache after the separate cold request (`Cold (ms)`). Tables that fit within `128MB` (`crm_deals`, `crm_companies`, `crm_people`, `crm_deal_line_items`, `crm_field_index`) show `0` shared reads in `EXPLAIN (ANALYZE, BUFFERS)`, while sequential scans of `crm_activities` (`500,000` rows, larger than `128MB` shared buffers) spill to OS page cache reads (`8,299 to 11,097` shared read blocks per full scan).

### End-to-end latency on `after_0039` (`0001..0040`, 500k activities)

Measured over real loopback TCP on Apple M6 against local PostgreSQL 18.7 (`SELECT 1` p50 `0.054 ms`, `errors: 0` on every workload).

| Workload | Warm runs | Cold (ms) | Warm avg (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Min to Max (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `GET /v1/pipelines/sales/board?stage_limit=25` | 25 | 23.65 | 21.80 | 22.88 | 27.93 | 30.48 | 16.20 to 30.48 |
| `GET /v1/pipelines/sales/stages/proposal/deals?limit=25&sort=amount_desc&cursor=page20` | 25 | 2.83 | 2.97 | 2.95 | 3.87 | 3.92 | 2.32 to 3.92 |
| `GET /v1/pipelines/sales/stages/proposal/deals?limit=25&sort=updated_desc&cursor=page20` | 25 | 2.22 | 1.89 | 1.89 | 2.29 | 3.26 | 1.51 to 3.26 |
| `GET /v1/objects/person/records/:hotId/context` (top-100 of 500k activities) | 25 | 19.19 | 3.85 | 3.35 | 7.28 | 8.42 | 2.88 to 8.42 |
| `GET /v1/today` (25 recent of 500k activities + 5k deals SQL agg) | 25 | 23.20 | 11.24 | 10.92 | 13.07 | 18.53 | 9.41 to 18.53 |
| `POST /v1/objects/person/query` (`LIMIT 50` default sort over 25k people) | 25 | 4.54 | 1.97 | 1.93 | 2.13 | 3.59 | 1.61 to 3.59 |
| `POST /v1/objects/subscription/query` (`ILIKE` over 8k `crm_field_index` rows) | 25 | 6.69 | 1.60 | 1.56 | 1.84 | 1.91 | 1.42 to 1.91 |
| `GET /v1/analytics/renewals` (5k companies + 5k deals + 2.5k line items) | 25 | 7.27 | 5.63 | 5.46 | 6.76 | 7.75 | 4.80 to 7.75 |
| `revenue.getAuthoritativePipelineSummary` (5k deals SQL aggregate) | 25 | 10.27 | 11.16 | 11.14 | 12.97 | 13.74 | 8.84 to 13.74 |
| `POST /v1/agent/ask/v2` (grounded pipeline summary) | 15 | 174.93 | 163.45 | 166.77 | 182.31 | 182.31 | 140.89 to 182.31 |
| `POST /v1/search/hybrid` (FTS + trigram across 500k activities) | 25 | 1695.44 | 3311.04 | 1802.49 | 16691.04 | 23843.48 | 1424.94 to 23843.48 |
| `resolvePeopleByEmailIdentities` (100 emails vs 25k people) | 25 | 19.38 | 7.12 | 5.85 | 12.48 | 21.22 | 4.25 to 21.22 |
| `ingestMailboxMessages` (100 emails vs 25k people + activity writes) | 10 | 143.07 | 48.99 | 40.19 | 68.72 | 68.72 | 36.82 to 68.72 |

### Before-`0039` (`0001..0038`) vs after-`0039` (`0001..0040`) interleaved comparison

Both databases ran identical application code (including the `suppressions.ts` and `revenue-analytics.ts` SQL pushdowns) and identical 500k-activity data, interleaved per iteration so shared-host jitter affected both equally.

| Workload | Before p50 (ms) | After p50 (ms) | p50 speedup | Before p95 (ms) | After p95 (ms) | p95 speedup | Verdict |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `GET /v1/today` | 51.18 | 10.92 | **4.69x** | 63.83 | 13.07 | **4.88x** | Faster (`crm_activities_org_occurred_id_idx` removes 500k-row `Seq Scan`) |
| `POST /v1/objects/person/query` (`LIMIT 50`) | 13.34 | 1.93 | **6.91x** | 14.84 | 2.13 | **6.97x** | Faster (`crm_people_org_created_id_idx` removes 25k-row `Seq Scan`) |
| `GET /v1/analytics/renewals` | 36.53 | 5.46 | **6.69x** | 43.71 | 6.76 | **6.47x** | Faster (all 3 `0039` indexes hit: companies, deals, lateral line items) |
| `resolvePeopleByEmailIdentities` (100 emails) | 16.72 | 5.85 | **2.86x** | 37.65 | 12.48 | **3.02x** | Faster (partial indexes skip 96% sparse people rows; 26x faster than pre-pushdown `152.6 ms` correlated `EXISTS`) |
| `ingestMailboxMessages` (100 emails) | 45.23 | 40.19 | **1.13x** | 55.88 | 68.72 | 0.81x | Faster at p50; remaining ~34 ms bound by 100-row activity inserts and GIN maintenance |
| `GET /v1/pipelines/sales/stages/proposal/deals` (`updated_desc`, page 20) | 1.76 | 1.89 | 0.93x | 3.79 | 2.29 | **1.66x** | Within noise at p50 (pre-`0039` `crm_deals_org_updated_idx` already served index scan); tighter p95 |
| `GET /v1/pipelines/sales/stages/proposal/deals` (`amount_desc`, page 20) | 2.92 | 2.95 | 0.99x | 3.60 | 3.87 | 0.93x | No measurable difference (pre-`0039` `crm_deals_pipeline_stage_amount_idx` already served bitmap scan) |
| `GET /v1/pipelines/sales/board?stage_limit=25` | 22.08 | 22.88 | 0.97x | 26.30 | 27.93 | 0.94x | No measurable difference in single-tenant DB (aggregates 100% of 5k deals) |
| `GET /v1/objects/person/records/:hotId/context` | 3.19 | 3.35 | 0.95x | 6.31 | 7.28 | 0.87x | Within noise (`crm_activities_org_rec_occurred_id_idx` adds `id DESC` tiebreaker over pre-`0039` `crm_activities_org_rec_idx`) |
| `POST /v1/objects/subscription/query` (`ILIKE`) | 1.61 | 1.56 | 1.03x | 1.83 | 1.84 | 0.99x | No measurable difference at 2k rows/field (PG 18 picks `Index Only Scan` on `crm_fi_text_idx`) |
| `revenue.getAuthoritativePipelineSummary` | 11.53 | 11.14 | 1.04x | 13.21 | 12.97 | 1.02x | No measurable difference in single-tenant DB (aggregates 100% of 5k deals) |
| `POST /v1/agent/ask/v2` | 167.90 | 166.77 | 1.01x | 195.84 | 182.31 | 1.07x | No measurable difference (SQL pipeline aggregate is 6.7% of request; snapshot assembly and turn writes dominate) |
| `POST /v1/search/hybrid` | 1591.48 | 1802.49 | 0.88x | 12548.47 | 16691.04 | 0.75x | Bound by 500k-row `Seq Scan (crm_activities)` and OS cache contention (see limiters below) |

### Post-timing `EXPLAIN (ANALYZE, BUFFERS)` query plans (`crm_app`, `FORCE RLS`)

Captured in a separate post-timing pass inside `BEGIN; SELECT set_config('app.org_id', $1, true); ... ROLLBACK;` on the exact SQL statements executed by each endpoint so profiling never perturbed HTTP latencies.

| Query | Before plan (ms) | Before exec (ms) | Before hit / read | After plan (ms) | After exec (ms) | After hit / read | After key scan nodes (`crm_app` `FORCE RLS`) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `today_briefing_500k_activities` | 1.140 | 61.672 | 4,698 / 8,619 | 1.374 | 10.016 | 394 / 0 | `Index Scan (crm_activities_org_occurred_id_idx)`, `Seq Scan (crm_deals)` |
| `person_query_default_sort_25k` | 0.128 | 14.787 | 757 / 0 | 0.038 | 0.034 | 9 / 0 | `Index Scan (crm_people_org_created_id_idx)` |
| `renewal_radar_source_data` | 0.178 | 39.666 | 17,912 / 0 | 0.139 | 3.250 | 1,131 / 0 | `Index Scan (crm_companies_org_arr_updated_idx)`, `Index Scan (crm_deals_org_updated_id_idx)`, `Index Scan (crm_deal_line_items_org_deal_idx)` |
| `resolve_email_identities_100_vs_25k` | 0.378 | 10.832 | 2,651 / 0 | 0.347 | 3.430 | 1,924 / 0 | `Index Scan (crm_people_org_email_uidx)`, `Index Scan (crm_people_nonempty_emails_json_idx)`, `Index Scan (crm_people_nonempty_custom_fields_idx)` |
| `person_360_context_500k_activities` | 0.486 | 1.208 | 292 / 0 | 0.513 | 1.260 | 291 / 0 | `Index Scan (crm_people_pkey)`, `Index Scan (crm_activities_org_rec_occurred_id_idx)`, `Bitmap Index Scan (crm_record_links_src_idx, crm_record_links_tgt_idx)` |
| `pipeline_stage_deep_cursor_updated_desc` | 0.294 | 0.422 | 127 / 0 | 0.290 | 0.401 | 127 / 0 | `Index Scan (crm_deals_org_updated_idx)`, `Index Scan (crm_companies_pkey)`, `Index Only Scan (crm_record_links_src_idx)` |
| `pipeline_stage_deep_cursor_amount_desc` | 0.286 | 1.399 | 391 / 0 | 0.370 | 1.384 | 391 / 0 | `Bitmap Index Scan (crm_deals_pipeline_stage_amount_idx)`, `Bitmap Heap Scan (crm_deals)`, `Index Only Scan (crm_record_links_src_idx)` |
| `subscription_query_ilike_field_index` | 0.181 | 0.413 | 159 / 0 | 0.152 | 0.379 | 156 / 0 | `Index Only Scan (crm_fi_text_idx)`, `Index Scan (crm_custom_records_pkey)` |
| `pipeline_board_paginated` | 0.520 | 18.141 | 666 / 0 | 0.640 | 17.981 | 666 / 0 | `Seq Scan (crm_deals)`, `Seq Scan (crm_companies)`, `Index Only Scan (crm_record_links_src_idx)` |
| `authoritative_pipeline_summary_5k` | 0.355 | 13.159 | 298 / 0 | 0.389 | 12.254 | 298 / 0 | `Seq Scan (crm_deals)`, `Seq Scan (crm_companies)` |
| `hybrid_search_500k_activities` | 1.181 | 2031.865 | 5,466 / 8,299 | 0.992 | 1854.716 | 2,602 / 11,097 | `Seq Scan (crm_activities)` (GIN indexes not selected; see limiter below) |

### What limits the 500k-activity scale numbers

- **`GET /v1/today` and `POST /v1/objects/person/query` drop to single-digit milliseconds once sequential scans disappear.** Before `0039`, `/v1/today` scanned all 500,000 rows of `crm_activities` (`13,317` buffer touches, `61.67 ms` SQL exec) to fetch 25 recent items. With `crm_activities_org_occurred_id_idx`, SQL exec dropped to `10.02 ms` (`394` shared hits, `0` reads), cutting HTTP p50 `4.69x` (`51.18 ms` to `10.92 ms`). On `POST /v1/objects/person/query`, `crm_people_org_created_id_idx` dropped SQL exec from `14.79 ms` (`757` hits) to `0.034 ms` (`9` hits), cutting HTTP p50 `6.91x` (`13.34 ms` to `1.93 ms`).
- **Lateral line-item probing plus three `0039` indexes cut `GET /v1/analytics/renewals` by `6.69x`.** Replacing the full-table `GROUP BY deal_id` join in `getRenewalRadarSourceData` with `LEFT JOIN LATERAL (... WHERE org_id = d.org_id AND deal_id = d.id)` paired with `crm_companies_org_arr_updated_idx`, `crm_deals_org_updated_id_idx`, and `crm_deal_line_items_org_deal_idx` reduced buffer touches from `17,912` to `1,131` (`15.8x` reduction), SQL exec from `39.67 ms` to `3.25 ms`, and HTTP p50 from `36.53 ms` to `5.46 ms`.
- **Lateral hash-join extraction plus partial JSONB indexes cut 100-email contact resolution from `152.6 ms` to `5.85 ms`.** Before refactoring `buildCanonicalEmailIdentityMatchesSql`, a correlated `EXISTS` nested loop evaluated legacy regex extraction `100 targets x 500 non-empty rows = 50,000` times (`152.59 ms` p50 before `0039`, `134.90 ms` after `0039`). Rewriting the `emails_json` and `custom_fields` branches as `CROSS JOIN LATERAL` extractions hash-joined against `targets` dropped `before_0039` p50 to `16.72 ms` (`Seq Scan` across 25,000 people), and migration `0039`'s partial indexes (`crm_people_nonempty_emails_json_idx` and `crm_people_nonempty_custom_fields_idx`) cut it another `2.86x` to `5.85 ms` (`3.43 ms` SQL exec). In `ingestMailboxMessages`, the remaining `~34 ms` is write latency for inserting 100 `crm_mailbox_sync_events` and 100 `crm_activities` rows and updating the 500k-row activity GIN indexes.
- **Per-stage pagination bounds Pipeline Kanban at `22.88 ms` p50 for 5,000 deals.** Returning 25 deals per stage (150 deals total) plus exact SQL currency aggregates across all 5,000 deals keeps board latency at `22.88 ms` p50, and deep page-20 stage cursors serve in `1.89 ms` (`updated_desc`) and `2.95 ms` (`amount_desc`). In a single-tenant database where 100% of `crm_deals` belongs to one org (~180 heap pages), PostgreSQL rightly prefers sequential scans for whole-pipeline aggregates (`11.14 ms` p50); multi-tenant databases use `crm_deals_pipeline_agg_cover_idx` to skip other tenants.
- **Why `subscription` `ILIKE` picked `crm_fi_text_idx` over `crm_fi_val_text_trgm_idx` at 8k rows.** With 4 indexed fields across 2,000 subscriptions, the `subscription_code` field holds 2,000 entries (~12 B-tree leaf pages). PostgreSQL 18 chose an `Index Only Scan` on `crm_fi_text_idx` (`0.38 ms`, `156` hits) rather than a GIN bitmap heap scan on `crm_fi_val_text_trgm_idx`, which activates at higher per-field text cardinalities.
- **Known limiter on `POST /v1/search/hybrid` at 500,000 activities (`1.80 s` p50).** `EXPLAIN (ANALYZE, BUFFERS)` confirms `hybridSearch` (`packages/db/src/search.ts`) executes a `Seq Scan` over all 500,000 `crm_activities` rows (`1,854.7 ms` exec, `11,097` shared reads spilling past `128MB` `shared_buffers`) because its `WHERE` clause combines a parameterized boolean `OR` (`NOT $9::boolean OR ...`) with non-inlined `CROSS JOIN q` columns (`q.tsq_exp`, `q.raw_q`), preventing PostgreSQL 18 from selecting the existing `crm_activities_fts_idx` and `crm_activities_summary_trgm_idx` GIN indexes. Splitting the indexed and fallback queries into direct bound parameters is tracked as a targeted follow-up optimization.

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
